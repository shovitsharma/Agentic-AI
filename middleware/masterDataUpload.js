import multer from 'multer';

const allowedExtensions = ['.csv', '.xlsx'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const name = String(file.originalname || '').toLowerCase();
    const extensionOk = allowedExtensions.some((extension) => name.endsWith(extension));
    if (extensionOk) return cb(null, true);
    cb(new Error('Please choose a .csv or .xlsx file.'));
  }
});

export default upload;
