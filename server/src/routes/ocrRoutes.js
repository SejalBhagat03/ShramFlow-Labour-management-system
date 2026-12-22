const express = require('express');
const router = express.Router();
const multer = require('multer');
const ocrController = require('../controllers/ocrController');
const { protect, authorize } = require('../middlewares/authMiddleware');

const ALLOWED_MIME_TYPES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif'
]);

// Configure multer to store uploaded image files in a bounded memory buffer
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024 // 10 MB limit
    },
    fileFilter: (req, file, cb) => {
        if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
            const err = new Error('Only image files (JPEG, PNG, WebP, HEIC) are allowed');
            err.statusCode = 400;
            return cb(err, false);
        }
        cb(null, true);
    }
});

// Route for parsing diary image using standard base64 payloads
router.post('/parse-diary', protect, authorize(['supervisor', 'admin']), ocrController.parseDiaryImage);

// Route for uploading files (multipart/form-data) for local Tesseract OCR + AI parsing
router.post('/scan', protect, authorize(['supervisor', 'admin']), upload.single('image'), ocrController.scanImage);

module.exports = router;
