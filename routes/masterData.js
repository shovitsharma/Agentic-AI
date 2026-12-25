import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import masterDataWorkspace from '../middleware/masterDataWorkspace.js';
import upload from '../middleware/masterDataUpload.js';
import {
  addField,
  bulkDeleteContacts,
  createContact,
  createSheet,
  deleteContact,
  deleteField,
  deleteSheet,
  exportContacts,
  getSheet,
  listContacts,
  listSheets,
  reorderFields,
  updateContact,
  updateField,
  updateSheet
} from '../controllers/masterDataController.js';
import {
  downloadImportErrors,
  getImportJob,
  previewImport,
  startImport
} from '../controllers/masterImportController.js';
import {
  addMembers,
  createGroup,
  deleteGroup,
  exportMembers,
  getGroup,
  listGroups,
  listMembers,
  removeMembers,
  updateGroup
} from '../controllers/masterGroupController.js';

const router = express.Router();

router.use(verifyJWT, masterDataWorkspace);

router.get('/sheets', listSheets);
router.post('/sheets', createSheet);
router.get('/sheets/:id', getSheet);
router.patch('/sheets/:id', updateSheet);
router.delete('/sheets/:id', deleteSheet);
router.post('/sheets/:id/fields', addField);
router.patch('/sheets/:id/fields/reorder', reorderFields);
router.patch('/sheets/:id/fields/:key', updateField);
router.delete('/sheets/:id/fields/:key', deleteField);
router.get('/sheets/:id/contacts', listContacts);
router.post('/sheets/:id/contacts', createContact);
router.post('/sheets/:id/contacts/bulk-delete', bulkDeleteContacts);
router.get('/sheets/:id/export', exportContacts);
router.patch('/contacts/:id', updateContact);
router.delete('/contacts/:id', deleteContact);

router.post('/imports/preview', upload.single('file'), previewImport);
router.post('/imports', upload.single('file'), startImport);
router.get('/imports/:id', getImportJob);
router.get('/imports/:id/errors.csv', downloadImportErrors);

router.get('/groups', listGroups);
router.post('/groups', createGroup);
router.get('/groups/:id', getGroup);
router.patch('/groups/:id', updateGroup);
router.delete('/groups/:id', deleteGroup);
router.get('/groups/:id/members', listMembers);
router.post('/groups/:id/members', addMembers);
router.delete('/groups/:id/members', removeMembers);
router.get('/groups/:id/export', exportMembers);

router.use((error, _req, res, _next) => {
  res.status(error?.statusCode || 400).json({
    success: false,
    statusCode: error?.statusCode || 400,
    message: error?.message || 'The request could not be completed.',
    data: null
  });
});

export default router;
