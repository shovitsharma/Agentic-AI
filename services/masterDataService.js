import MasterGroup from '../models/MasterGroup.js';
import MasterGroupMember from '../models/MasterGroupMember.js';

export const recomputeGroupCount = async (workspaceId, groupId) => {
  const memberCount = await MasterGroupMember.countDocuments({ workspaceId, groupId });
  await MasterGroup.updateOne({ _id: groupId, workspaceId }, { $set: { memberCount } });
  return memberCount;
};

export const addContactsToGroup = async ({ workspaceId, groupId, contacts, addedBy = null, recompute = true }) => {
  if (!contacts?.length) return 0;
  const ops = contacts
    .filter((contact) => contact?._id && contact?.phone)
    .map((contact) => ({
      updateOne: {
        filter: { workspaceId, groupId, phone: contact.phone },
        update: {
          $setOnInsert: {
            workspaceId,
            groupId,
            contactId: contact._id,
            sheetId: contact.sheetId,
            phone: contact.phone,
            addedBy
          }
        },
        upsert: true
      }
    }));
  if (!ops.length) return 0;
  let result;
  try {
    result = await MasterGroupMember.bulkWrite(ops, { ordered: false });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    result = error.result || {};
  }
  if (recompute) await recomputeGroupCount(workspaceId, groupId);
  return result.upsertedCount || 0;
};

export const removeContactMemberships = async (workspaceId, contactIds = []) => {
  if (!contactIds.length) return;
  const groups = await MasterGroupMember.distinct('groupId', {
    workspaceId,
    contactId: { $in: contactIds }
  });
  await MasterGroupMember.deleteMany({ workspaceId, contactId: { $in: contactIds } });
  await Promise.all(groups.map((groupId) => recomputeGroupCount(workspaceId, groupId)));
};

export const removeSheetMemberships = async (workspaceId, sheetId) => {
  const groups = await MasterGroupMember.distinct('groupId', { workspaceId, sheetId });
  await MasterGroupMember.deleteMany({ workspaceId, sheetId });
  await Promise.all(groups.map((groupId) => recomputeGroupCount(workspaceId, groupId)));
};
