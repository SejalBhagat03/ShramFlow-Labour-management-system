const express = require('express');
const router = express.Router();
const multer = require('multer');
const ocrController = require('../controllers/ocrController');
const AppError = require('../core/AppError');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { aiUserLimiter } = require('../middlewares/rateLimiters');

const ALLOWED_MIME_TYPES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/heic',
    'image/heif'
]);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024
    },
    fileFilter: (_req, file, cb) => {
        if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
            return cb(AppError.badRequest('Only image files (JPEG, PNG, WebP, HEIC) are allowed', 'INVALID_FILE_TYPE'), false);
        }
        cb(null, true);
    }
});

// Rate limiter runs AFTER protect so limits apply per account (not shared site NAT IP)
router.post('/parse-diary', protect, authorize(['supervisor', 'admin']), aiUserLimiter, ocrController.parseDiaryImage);
router.post('/scan', protect, authorize(['supervisor', 'admin']), aiUserLimiter, upload.single('image'), ocrController.scanImage);

module.exports = router;
