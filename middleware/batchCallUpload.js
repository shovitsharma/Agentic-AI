import multer from 'multer';

const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
    const allowedMimes = [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-excel',
        'application/octet-stream',
        'text/csv',
        'application/csv',
        'text/plain'
    ];

    if (allowedMimes.includes(file.mimetype) || 
        file.originalname.endsWith('.csv') ||
        file.originalname.endsWith('.xlsx') || 
        file.originalname.endsWith('.xls')) {
        cb(null, true);
    } else {
        cb(new Error('Invalid file type. Only CSV or Excel files are allowed.'), false);
    }
};

const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 5 * 1024 * 1024, // 5MB limit
    }
});

export default upload;
