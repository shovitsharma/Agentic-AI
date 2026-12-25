import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import {
  buildSearchText,
  coerceValue,
  dedupeFieldsByLabel,
  escapeCsvCell,
  normalizeFields,
  sanitizeKey
} from '../utils/masterDataFields.js';
import {
  buildContactFromRow,
  buildImportContactUpsert,
  detectMapping,
  makeErrorCsv,
  parseWorkbook
} from '../services/masterDataImportService.js';

test('normalizeFields keeps exactly one required phone column', () => {
  const fields = normalizeFields([
    { key: 'phone', label: 'Phone', type: 'phone', required: true },
    { key: 'name', label: 'Name', type: 'text' },
    { label: 'City', type: 'text' }
  ]);
  assert.equal(fields.filter((field) => field.key === 'phone').length, 1);
  assert.equal(fields[0].required, true);
  assert.ok(fields.some((field) => field.label === 'City'));
});

test('field labels are deduplicated and every extra detail is plain text', () => {
  const fields = normalizeFields([
    { key: 'phone', label: 'Phone', type: 'phone', required: true },
    { key: 'name', label: 'Name', type: 'email' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'detail_1', label: 'Name', type: 'number' },
    { key: 'detail_2', label: 'Phone', type: 'text' },
    { key: 'detail_3', label: 'Address', type: 'select', options: ['A', 'B'] }
  ]);
  assert.deepEqual(fields.map((field) => field.label), ['Phone', 'Name', 'Email', 'Address']);
  assert.deepEqual(fields.map((field) => field.type), ['phone', 'text', 'text', 'text']);
  assert.deepEqual(fields[3].options, []);
  assert.equal(dedupeFieldsByLabel(fields).length, fields.length);
});

test('sanitizeKey blocks reserved and unsafe names', () => {
  assert.equal(sanitizeKey('Full Name'), 'full_name');
  assert.equal(sanitizeKey('$where'), 'where');
  assert.equal(sanitizeKey('data'), 'detail_data');
  assert.equal(sanitizeKey('constructor'), 'detail_constructor');
  assert.equal(sanitizeKey('2nd phone'), 'd_2nd_phone');
});

test('coerceValue validates numbers, dates, booleans and email', () => {
  assert.deepEqual(coerceValue({ label: 'Age', type: 'number' }, '42'), { ok: true, value: 42 });
  assert.deepEqual(coerceValue({ label: 'City', type: 'text' }, 42), { ok: true, value: '42' });
  assert.equal(coerceValue({ label: 'Age', type: 'number' }, 'abc').ok, false);
  assert.equal(coerceValue({ label: 'Email', type: 'email' }, 'not-an-email').ok, false);
  assert.deepEqual(coerceValue({ label: 'Active', type: 'boolean' }, 'yes'), { ok: true, value: true });
  assert.equal(coerceValue({ label: 'When', type: 'date' }, '2026-10-21').value, '2026-10-21');
});

test('CSV parsing detects columns and builds a normalized contact', async () => {
  const csv = Buffer.from('Mobile Number,Full Name,Email,City\n9876543210,Anil,anil@example.com,Hyderabad\n');
  const parsed = await parseWorkbook(csv, 'people.csv');
  assert.equal(parsed.totalRows, 1);
  assert.deepEqual(parsed.headers.map((header) => header.label), ['Mobile Number', 'Full Name', 'Email', 'City']);

  const fields = normalizeFields([
    { key: 'phone', label: 'Phone', type: 'phone', required: true },
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'city', label: 'City', type: 'text' }
  ]);
  const mapping = { ...detectMapping(parsed.headers), city: 4 };
  const contact = buildContactFromRow({ values: parsed.rows[0].values, fields, mapping, defaultCountryCode: '91' });
  assert.equal(contact.phone, '+919876543210');
  assert.equal(contact.data.city, 'Hyderabad');
  assert.match(buildSearchText(contact.phone, contact.data), /hyderabad/);
});

test('CSV headers with a byte-order mark still match phone columns', async () => {
  const csv = Buffer.from('\uFEFFPhone,Name\n9876543210,Anil\n');
  const parsed = await parseWorkbook(csv, 'people.csv');
  assert.equal(parsed.headers[0].label, 'Phone');
  assert.equal(detectMapping(parsed.headers).phone, 1);
});

test('XLSX parsing works with ExcelJS files', async () => {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('People');
  worksheet.addRow(['Phone', 'Name']);
  worksheet.addRow(['9988776655', 'Priya']);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const parsed = await parseWorkbook(buffer, 'people.xlsx');
  assert.equal(parsed.totalRows, 1);
  assert.equal(parsed.rows[0].values[1], '9988776655');
});

test('error CSV is downloadable even when reasons contain commas', () => {
  const csv = makeErrorCsv([{ row: 3, message: 'Phone is invalid, needs 10 digits' }]);
  assert.match(csv, /^Row,Reason/);
  assert.match(csv, /"Phone is invalid, needs 10 digits"/);
});

test('createGroup creates a group without a missing-helper crash', async () => {
  const { default: MasterGroup } = await import('../models/MasterGroup.js');
  const { createGroup } = await import('../controllers/masterGroupController.js');
  const original = MasterGroup.create;
  const userId = new mongoose.Types.ObjectId();
  const workspaceId = new mongoose.Types.ObjectId();
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  MasterGroup.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() });
  try {
    await createGroup({ body: { name: 'Test group' }, user: { _id: userId }, workspaceId }, res, () => {});
  } finally {
    MasterGroup.create = original;
  }
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.group.name, 'Test group');
});

test('createGroup rejects an empty name with a friendly error', async () => {
  const { createGroup } = await import('../controllers/masterGroupController.js');
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  await createGroup({
    body: {},
    user: { _id: new mongoose.Types.ObjectId() },
    workspaceId: new mongoose.Types.ObjectId()
  }, res, () => {});
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.message, 'Please give this group a name.');
});

test('createSheet removes duplicate details before saving', async () => {
  const { default: MasterSheet } = await import('../models/MasterSheet.js');
  const { createSheet } = await import('../controllers/masterDataController.js');
  const original = MasterSheet.create;
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  MasterSheet.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() });
  try {
    await createSheet({
      body: {
        name: 'Test list',
        fields: [
          { key: 'phone', label: 'Phone', type: 'phone', required: true },
          { key: 'name', label: 'Name', type: 'email' },
          { key: 'email', label: 'Email', type: 'email' },
          { key: 'detail_1', label: 'Name', type: 'number' },
          { key: 'detail_2', label: 'Phone', type: 'text' },
          { key: 'detail_3', label: 'Address', type: 'select', options: ['A'] }
        ]
      },
      user: { _id: new mongoose.Types.ObjectId() },
      workspaceId: new mongoose.Types.ObjectId()
    }, res, () => {});
  } finally {
    MasterSheet.create = original;
  }
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body.data.sheet.fields.map((field) => field.label), ['Phone', 'Name', 'Email', 'Address']);
  assert.deepEqual(res.body.data.sheet.fields.map((field) => field.type), ['phone', 'text', 'text', 'text']);
});

test('createContact saves a person without a missing user-model error', async () => {
  const { default: MasterSheet } = await import('../models/MasterSheet.js');
  const { default: MasterContact } = await import('../models/MasterContact.js');
  const { default: User } = await import('../models/User.js');
  const { createContact } = await import('../controllers/masterDataController.js');
  const originalFindOne = MasterSheet.findOne;
  const originalUpdateOne = MasterSheet.updateOne;
  const originalCreate = MasterContact.create;
  const originalUserFindById = User.findById;
  const sheetId = new mongoose.Types.ObjectId();
  const workspaceId = new mongoose.Types.ObjectId();
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  MasterSheet.findOne = async () => ({
    _id: sheetId,
    workspaceId,
    fields: normalizeFields([
      { key: 'phone', label: 'Phone', type: 'phone', required: true },
      { key: 'name', label: 'Name', type: 'text' }
    ])
  });
  MasterSheet.updateOne = async () => ({ acknowledged: true });
  MasterContact.create = async (doc) => ({ ...doc, _id: new mongoose.Types.ObjectId() });
  User.findById = () => ({ select: () => ({ lean: async () => ({ defaultCountryCode: '91' }) }) });
  try {
    await createContact({
      params: { id: String(sheetId) },
      body: { phone: '9876543210', data: { name: 'Anil' } },
      user: { _id: new mongoose.Types.ObjectId() },
      workspaceId
    }, res, () => {});
  } finally {
    MasterSheet.findOne = originalFindOne;
    MasterSheet.updateOne = originalUpdateOne;
    MasterContact.create = originalCreate;
    User.findById = originalUserFindById;
  }
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.contact.phone, '+919876543210');
  assert.equal(res.body.data.contact.data.name, 'Anil');
});


test('CSV export keeps phone numbers dialable and still blocks formulas', () => {
  assert.equal(escapeCsvCell('+919876543210'), '+919876543210');
  assert.equal(escapeCsvCell('-5'), '-5');
  assert.equal(escapeCsvCell('=1+1'), "'=1+1");
  assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(escapeCsvCell('-cmd'), "'-cmd");
  assert.equal(escapeCsvCell('+1+2'), "'+1+2");
  assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");
});

test('error CSV uses the same safe escaping', () => {
  const csv = makeErrorCsv([{ row: 2, message: '=HYPERLINK("http://x")' }]);
  assert.match(csv, /2,"'=HYPERLINK/);
});

test('group export reads member list ids and keeps real detail labels', async () => {
  const { default: MasterGroup } = await import('../models/MasterGroup.js');
  const { default: MasterGroupMember } = await import('../models/MasterGroupMember.js');
  const { default: MasterContact } = await import('../models/MasterContact.js');
  const { default: MasterSheet } = await import('../models/MasterSheet.js');
  const { exportMembers } = await import('../controllers/masterGroupController.js');
  const originalGroupFind = MasterGroup.findOne;
  const originalMemberFind = MasterGroupMember.find;
  const originalContactFind = MasterContact.find;
  const originalSheetFind = MasterSheet.find;
  const groupId = new mongoose.Types.ObjectId();
  const contactId = new mongoose.Types.ObjectId();
  const sheetId = new mongoose.Types.ObjectId();
  const workspaceId = new mongoose.Types.ObjectId();
  let requestedSheetIds = null;
  const res = {
    headers: {},
    chunks: [],
    setHeader(key, value) { this.headers[key] = value; return this; },
    write(chunk) { this.chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk) this.chunks.push(String(chunk)); return this; }
  };
  MasterGroup.findOne = async () => ({ _id: groupId, name: 'Test group' });
  MasterGroupMember.find = () => ({ select: () => ({ lean: async () => [{ contactId, phone: '+919876543210', sheetId }] }) });
  MasterContact.find = () => ({ select: () => ({ lean: async () => [{ _id: contactId, phone: '+919876543210', data: { name: 'Anil', city: 'Pune' } }] }) });
  MasterSheet.find = (query) => {
    requestedSheetIds = query._id.$in;
    return { select: () => ({ lean: async () => [{ _id: sheetId, fields: [
      { key: 'phone', label: 'Phone' },
      { key: 'name', label: 'Name' },
      { key: 'email', label: 'Email' },
      { key: 'city', label: 'City' }
    ] }] }) };
  };
  try {
    await exportMembers({
      params: { id: String(groupId) },
      query: { format: 'csv' },
      user: { _id: new mongoose.Types.ObjectId() },
      workspaceId
    }, res, () => {});
  } finally {
    MasterGroup.findOne = originalGroupFind;
    MasterGroupMember.find = originalMemberFind;
    MasterContact.find = originalContactFind;
    MasterSheet.find = originalSheetFind;
  }
  assert.deepEqual(requestedSheetIds, [String(sheetId)]);
  assert.equal(res.chunks[0].trim(), 'Phone,Name,Email,City');
  assert.equal(res.chunks[1].trim(), '+919876543210,Anil,,Pune');
});

test('changing a contact phone cannot leave a group half updated', async () => {
  const { default: MasterContact } = await import('../models/MasterContact.js');
  const { default: MasterSheet } = await import('../models/MasterSheet.js');
  const { default: MasterGroupMember } = await import('../models/MasterGroupMember.js');
  const { default: User } = await import('../models/User.js');
  const { updateContact } = await import('../controllers/masterDataController.js');
  const originalContactFindOne = MasterContact.findOne;
  const originalSheetFindOne = MasterSheet.findOne;
  const originalMemberFind = MasterGroupMember.find;
  const originalMemberFindOne = MasterGroupMember.findOne;
  const originalUserFindById = User.findById;
  const contactId = new mongoose.Types.ObjectId();
  const sheetId = new mongoose.Types.ObjectId();
  const groupId = new mongoose.Types.ObjectId();
  const workspaceId = new mongoose.Types.ObjectId();
  let saved = false;
  const contact = {
    _id: contactId,
    sheetId,
    phone: '+919876543210',
    phoneRaw: '9876543210',
    data: { name: 'Anil' },
    save: async () => { saved = true; }
  };
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  MasterContact.findOne = async () => contact;
  MasterSheet.findOne = async () => ({
    _id: sheetId,
    fields: normalizeFields([
      { key: 'phone', label: 'Phone', type: 'phone', required: true },
      { key: 'name', label: 'Name', type: 'text' }
    ])
  });
  User.findById = () => ({ select: () => ({ lean: async () => ({ defaultCountryCode: '91' }) }) });
  MasterGroupMember.find = () => ({ select: () => ({ lean: async () => [{ groupId }] }) });
  MasterGroupMember.findOne = () => ({ select: () => ({ lean: async () => ({ _id: new mongoose.Types.ObjectId() }) }) });
  try {
    await updateContact({
      params: { id: String(contactId) },
      body: { phone: '9999999999', data: { name: 'Anil' } },
      user: { _id: new mongoose.Types.ObjectId() },
      workspaceId
    }, res, () => {});
  } finally {
    MasterContact.findOne = originalContactFindOne;
    MasterSheet.findOne = originalSheetFindOne;
    MasterGroupMember.find = originalMemberFind;
    MasterGroupMember.findOne = originalMemberFindOne;
    User.findById = originalUserFindById;
  }
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /already used by someone else in this group/);
  assert.equal(saved, false);
});


test('import updates never put the same field in $set and $setOnInsert', () => {
  const now = new Date();
  const workspaceId = new mongoose.Types.ObjectId();
  const sheetId = new mongoose.Types.ObjectId();
  const importJobId = new mongoose.Types.ObjectId();
  const contact = {
    phone: '+919876543210',
    phoneRaw: '9876543210',
    data: { name: 'Anil', city: 'Pune' },
    searchText: 'anil pune'
  };
  for (const duplicatePolicy of ['skip', 'overwrite']) {
    const op = buildImportContactUpsert({ workspaceId, sheetId, importJobId, duplicatePolicy, contact, now });
    const update = op.updateOne.update;
    const setKeys = Object.keys(update.$set || {});
    const insertKeys = Object.keys(update.$setOnInsert || {});
    assert.deepEqual(setKeys.filter((key) => insertKeys.includes(key)), []);
    assert.equal(op.updateOne.filter.phone, contact.phone);
    assert.equal(op.updateOne.upsert, true);
    if (duplicatePolicy === 'skip') {
      assert.equal(update.$set, undefined);
      assert.equal(update.$setOnInsert.data.city, 'Pune');
      assert.equal(update.$setOnInsert.updatedAt, now);
    } else {
      assert.equal(update.$set.data.city, 'Pune');
      assert.equal(update.$setOnInsert.data, undefined);
      assert.equal(update.$setOnInsert.createdAt, now);
    }
  }
});

test('adding members with an empty selection does not add the whole list', async () => {
  const { default: MasterGroup } = await import('../models/MasterGroup.js');
  const { default: MasterSheet } = await import('../models/MasterSheet.js');
  const { default: MasterContact } = await import('../models/MasterContact.js');
  const { addMembers } = await import('../controllers/masterGroupController.js');
  const originalGroupFindOne = MasterGroup.findOne;
  const originalSheetFindOne = MasterSheet.findOne;
  const originalContactFind = MasterContact.find;
  const groupId = new mongoose.Types.ObjectId();
  const sheetId = new mongoose.Types.ObjectId();
  let contactQueryCalled = false;
  MasterGroup.findOne = async () => ({ _id: groupId, source: 'manual' });
  MasterSheet.findOne = async () => ({ _id: sheetId });
  MasterContact.find = () => {
    contactQueryCalled = true;
    return { select: () => ({ limit: () => ({ lean: async () => [] }) }) };
  };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  try {
    await addMembers({
      params: { id: String(groupId) },
      body: { sheetId: String(sheetId), contactIds: [] },
      user: { _id: new mongoose.Types.ObjectId() },
      workspaceId: new mongoose.Types.ObjectId()
    }, res, () => {});
  } finally {
    MasterGroup.findOne = originalGroupFindOne;
    MasterSheet.findOne = originalSheetFindOne;
    MasterContact.find = originalContactFind;
  }
  assert.equal(contactQueryCalled, false);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /No people were selected/);
});
