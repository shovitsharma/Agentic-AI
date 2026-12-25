import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import { resolveRequiredDocs } from '../services/caCore.js';
import { normalizePhoneNumber } from '../utils/phone.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.resolve(here, '../../docs/templates/ca-pilot-clients.csv');
const samplePath = path.resolve(here, '../../docs/templates/ca-pilot-sample-data.csv');
const scratchUri = 'mongodb://127.0.0.1:27017/ca_platform_pilot_import_drill';
const headers = ['name', 'phone', 'email', 'service_type', 'financial_year', 'stage', 'branch_code', 'assigned_employee_email', 'notes'];
const services = [
  { name: 'ITR Filing', requiredDocs: ['PAN_CARD', 'FORM_16'] },
  { name: 'GST Registration', requiredDocs: ['PAN_CARD', 'GST_CERTIFICATE'] },
  { name: 'GST Return', requiredDocs: ['GST_CERTIFICATE', 'BANK_STATEMENT'] },
];
const stages = new Set(['enquiry', 'called', 'onboarded']);

const parseCsv = async (filename) => {
  const workbook = XLSX.read(await readFile(filename), { type: 'buffer', raw: false });
  const [columns = [], ...records] = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '', raw: false });
  const rows = records.filter((record) => record.some((value) => String(value).trim())).map((record) => Object.fromEntries(columns.map((column, index) => [column, record[index] ?? ''])));
  return { columns, rows };
};

test('pilot CSV sample maps, deduplicates, and creates client engagements in an isolated scratch database', async () => {
  const template = await parseCsv(templatePath);
  assert.deepEqual(template.columns, headers);
  assert.equal(template.rows.length, 0);

  const sample = await parseCsv(samplePath);
  assert.deepEqual(sample.columns, headers);
  assert.equal(sample.rows.length, 4);
  assert.ok(sample.rows.every((row) => String(row.email).endsWith('@example.invalid')));

  const seenPhones = new Set();
  const accepted = [];
  const skipped = [];
  for (const [index, raw] of sample.rows.entries()) {
    const row = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value || '').trim()]));
    const phone = normalizePhoneNumber(row.phone);
    assert.ok(row.name, `sample row ${index + 2} needs a name`);
    assert.ok(phone, `sample row ${index + 2} needs a valid phone`);
    assert.ok(stages.has(row.stage), `sample row ${index + 2} has an unknown stage`);
    assert.ok(/^\d{4}-\d{2}$/.test(row.financial_year), `sample row ${index + 2} has an invalid financial year`);
    assert.ok(resolveRequiredDocs(row.service_type, services).length, `sample row ${index + 2} has an unknown service`);
    if (seenPhones.has(phone)) skipped.push({ line: index + 2, reason: 'duplicate phone' });
    else { seenPhones.add(phone); accepted.push({ ...row, phone, requiredDocs: resolveRequiredDocs(row.service_type, services) }); }
  }
  assert.equal(accepted.length, 3);
  assert.deepEqual(skipped, [{ line: 4, reason: 'duplicate phone' }]);

  await mongoose.connect(scratchUri);
  try {
    await mongoose.connection.dropDatabase();
    const owner = new mongoose.Types.ObjectId();
    for (const row of accepted) {
      const client = await CaClient.create({
        owner,
        name: row.name,
        phone: row.phone,
        email: row.email,
        stage: row.stage,
        serviceType: row.service_type,
        services: [row.service_type],
        notes: row.notes,
        requiredDocs: row.requiredDocs,
        profile: { financialYear: row.financial_year },
      });
      await CaEngagement.create({
        owner,
        client: client._id,
        service: row.service_type,
        financialYear: row.financial_year,
        status: 'active',
        requiredDocs: row.requiredDocs,
        docChecklist: row.requiredDocs.map((docType) => ({ docType, status: 'required' })),
      });
    }
    assert.equal(await CaClient.countDocuments({ owner }), 3);
    assert.equal(await CaEngagement.countDocuments({ owner }), 3);
    assert.equal(await CaClient.countDocuments({ owner, phone: '+12025550101' }), 1);
    const gst = await CaEngagement.findOne({ owner, service: 'GST Registration' }).lean();
    assert.deepEqual(gst.requiredDocs, ['PAN_CARD', 'GST_CERTIFICATE']);
    assert.equal(gst.docChecklist.length, 2);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }

  console.log('Pilot import drill: 3 clients + 3 engagements created in scratch DB; 1 duplicate skipped; template headers matched.');
});
