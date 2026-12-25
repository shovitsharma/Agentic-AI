import mongoose from 'mongoose';
import User from '../models/User.js';
import MasterSheet from '../models/MasterSheet.js';
import MasterContact from '../models/MasterContact.js';
import MasterGroup from '../models/MasterGroup.js';
import MasterImportJob from '../models/MasterImportJob.js';
import { masterDataQueue } from '../config/queue.js';
import {
  buildContactFromRow,
  buildImportContactUpsert,
  deleteUpload,
  parseWorkbook,
  readUpload
} from '../services/masterDataImportService.js';
import { addContactsToGroup, recomputeGroupCount } from '../services/masterDataService.js';
import { buildSearchText } from '../utils/masterDataFields.js';

const CHUNK_SIZE = 1000;
const MAX_ERROR_SAMPLES = 500;

const pushErrors = (errors, additions) => {
  if (!additions.length || errors.length >= MAX_ERROR_SAMPLES) return;
  const room = MAX_ERROR_SAMPLES - errors.length;
  errors.push(...additions.slice(0, room));
};

const processMasterImport = async (job) => {
  const importJob = await MasterImportJob.findById(job.data.jobId);
  if (!importJob) return { skipped: true };
  if (['completed', 'partial'].includes(importJob.status)) return { skipped: true };

  importJob.status = 'processing';
  importJob.startedAt = new Date();
  await importJob.save();

  const errors = [...(importJob.errorSamples || [])];
  let totalRows = 0;
  let processedRows = 0;
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let succeeded = false;
  let sheet = null;

  try {
    sheet = await MasterSheet.findOne({
      _id: importJob.sheetId,
      workspaceId: importJob.workspaceId
    });
    if (!sheet) throw new Error('This list no longer exists.');

    const user = await User.findById(importJob.createdBy).select('defaultCountryCode').lean();
    const defaultCountryCode = user?.defaultCountryCode || '91';
    const groupExists = importJob.groupId
      ? await MasterGroup.exists({ _id: importJob.groupId, workspaceId: importJob.workspaceId })
      : null;
    const buffer = await readUpload(importJob.fileId);
    const parsed = await parseWorkbook(buffer, importJob.fileName);
    const rows = parsed.rows;
    totalRows = rows.length;
    importJob.totalRows = totalRows;
    await importJob.save();

    for (let start = 0; start < rows.length; start += CHUNK_SIZE) {
      const chunk = rows.slice(start, start + CHUNK_SIZE);
      const chunkErrors = [];
      const byPhone = new Map();

      for (const row of chunk) {
        const result = buildContactFromRow({
          values: row.values,
          fields: sheet.fields,
          mapping: importJob.mapping,
          defaultCountryCode
        });
        if (!result.ok) {
          failed += 1;
          chunkErrors.push({ row: row.rowNumber, message: result.message });
          continue;
        }
        if (byPhone.has(result.phone) && importJob.duplicatePolicy === 'skip') {
          skipped += 1;
          continue;
        }
        byPhone.set(result.phone, {
          ...result,
          searchText: buildSearchText(result.phone, result.data)
        });
      }

      const contacts = [...byPhone.values()];
      if (contacts.length) {
        const now = new Date();
        const ops = contacts.map((contact) => buildImportContactUpsert({
          workspaceId: importJob.workspaceId,
          sheetId: sheet._id,
          importJobId: importJob._id,
          duplicatePolicy: importJob.duplicatePolicy,
          contact,
          now
        }));

        // Use the native driver so Mongoose timestamps do not collide with our $setOnInsert.
        const result = await MasterContact.collection.bulkWrite(ops, { ordered: false });
        imported += result.upsertedCount || 0;
        if (importJob.duplicatePolicy === 'overwrite') {
          updated += result.modifiedCount || 0;
          skipped += Math.max(0, (result.matchedCount || 0) - (result.modifiedCount || 0));
        } else {
          skipped += result.matchedCount || 0;
        }

        if (importJob.groupId && groupExists) {
          const saved = await MasterContact.find({
            workspaceId: importJob.workspaceId,
            sheetId: sheet._id,
            phone: { $in: contacts.map((contact) => contact.phone) }
          }).select('_id sheetId phone').lean();
          await addContactsToGroup({
            workspaceId: importJob.workspaceId,
            groupId: importJob.groupId,
            contacts: saved,
            addedBy: importJob.createdBy,
            recompute: false
          });
        }
      }

      processedRows += chunk.length;
      pushErrors(errors, chunkErrors);
      await MasterImportJob.updateOne(
        { _id: importJob._id },
        {
          $set: {
            processedRows,
            imported,
            updated,
            skipped,
            failed,
            errorSamples: errors
          }
        }
      );
    }

    const contactCount = await MasterContact.countDocuments({
      workspaceId: importJob.workspaceId,
      sheetId: sheet._id
    });
    await MasterSheet.updateOne(
      { _id: sheet._id },
      { $set: { contactCount, lastImportAt: new Date(), lastImportJobId: importJob._id } }
    );

    if (importJob.groupId && groupExists) {
      await recomputeGroupCount(importJob.workspaceId, importJob.groupId);
      await MasterGroup.updateOne(
        { _id: importJob.groupId, workspaceId: importJob.workspaceId },
        { $set: { source: 'upload' } }
      );
    }

    const savedCount = imported + updated;
    importJob.status = failed > 0 ? (savedCount > 0 ? 'partial' : 'failed') : 'completed';
    importJob.processedRows = processedRows;
    importJob.imported = imported;
    importJob.updated = updated;
    importJob.skipped = skipped;
    importJob.failed = failed;
    importJob.errorSamples = errors;
    importJob.message = failed > 0
      ? `${savedCount} people saved. ${failed} rows need attention.`
      : `${savedCount} people saved.`;
    importJob.finishedAt = new Date();
    await importJob.save();
    succeeded = true;

    return { imported, updated, skipped, failed, totalRows };
  } catch (error) {
    if (sheet) {
      try {
        const contactCount = await MasterContact.countDocuments({
          workspaceId: importJob.workspaceId,
          sheetId: sheet._id
        });
        await MasterSheet.updateOne({ _id: sheet._id }, { $set: { contactCount } });
      } catch {
        // Keep the original import error as the useful failure.
      }
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts || 1);
    importJob.status = finalAttempt ? 'failed' : 'queued';
    importJob.message = finalAttempt
      ? (error.message || 'The file could not be imported.')
      : 'Trying again...';
    if (finalAttempt) importJob.finishedAt = new Date();
    importJob.totalRows = totalRows;
    importJob.processedRows = processedRows;
    importJob.imported = imported;
    importJob.updated = updated;
    importJob.skipped = skipped;
    importJob.failed = failed;
    importJob.errorSamples = errors;
    await importJob.save();
    throw error;
  } finally {
    const attempts = job.opts?.attempts || 1;
    if (succeeded || job.attemptsMade + 1 >= attempts) await deleteUpload(importJob.fileId);
  }
};

masterDataQueue.process('processMasterImport', 2, (job) => processMasterImport(job));

console.log('[MasterDataQueue] Import worker ready');

export default processMasterImport;
