const ocrService = require('../services/ocrService');
const AppError = require('../core/AppError');
const { logger } = require('../utils/logger');

const MAX_BASE64_LENGTH = Math.ceil(10 * 1024 * 1024 * 4 / 3) + 256; // ~10 MB decoded binary

/**
 * Endpoint to scan and parse multipart/form-data image uploads.
 */
exports.scanImage = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        if (!req.file) {
            return next(AppError.badRequest('No image file uploaded. Please upload a valid image.', 'IMAGE_REQUIRED'));
        }

        const result = await ocrService.scanAndParseImage(req.file.buffer, req.orgId);

        res.json({
            success: true,
            ...result
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'OCR scanImage error');
        next(error);
    }
};

/**
 * Backward-compatible endpoint to parse base64-encoded image strings.
 */
exports.parseDiaryImage = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { imageBase64 } = req.body || {};
        if (!imageBase64 || typeof imageBase64 !== 'string') {
            return next(AppError.badRequest('Missing imageBase64 data', 'IMAGE_REQUIRED'));
        }
        if (imageBase64.length > MAX_BASE64_LENGTH) {
            return next(AppError.payloadTooLarge('Image exceeds the 10 MB size limit', 'IMAGE_TOO_LARGE'));
        }

        let base64Data = imageBase64;
        if (imageBase64.includes('base64,')) {
            base64Data = imageBase64.split('base64,')[1];
        }

        const imageBuffer = Buffer.from(base64Data, 'base64');
        const result = await ocrService.scanAndParseImage(imageBuffer, req.orgId);

        res.json({
            success: true,
            entries: result.entries,
            rawText: result.rawText,
            confidence: result.confidence,
            isAiParsed: result.isAiParsed,
            warning: result.warning,
            message: `Successfully parsed ${result.entries?.length || 0} entries.`
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'OCR parseDiaryImage error');
        const msg = error?.message || '';
        if (msg.includes('leaked')) {
            return next(new AppError('AI API key rejected as leaked. Please update GEMINI_API_KEY.', 500, 'AI_KEY_INVALID'));
        }
        if (msg.includes('quota') || msg.includes('429')) {
            return next(AppError.tooManyRequests('API quota exceeded. Please try again shortly.', 'AI_QUOTA_EXCEEDED'));
        }
        next(error);
    }
};
