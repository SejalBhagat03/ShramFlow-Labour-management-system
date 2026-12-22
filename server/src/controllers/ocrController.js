const ocrService = require('../services/ocrService');

const MAX_BASE64_LENGTH = Math.ceil(10 * 1024 * 1024 * 4 / 3) + 256; // ~10 MB decoded binary

/**
 * Endpoint to scan and parse multipart/form-data image uploads.
 */
exports.scanImage = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        if (!req.file) {
            return res.status(400).json({ error: 'No image file uploaded. Please upload a valid image.' });
        }

        const result = await ocrService.scanAndParseImage(req.file.buffer, req.orgId);

        res.json({
            success: true,
            ...result
        });
    } catch (error) {
        console.error('[OcrController] scanImage Error:', error.message);
        next(error);
    }
};

/**
 * Backward-compatible endpoint to parse base64-encoded image strings.
 */
exports.parseDiaryImage = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { imageBase64 } = req.body;
        if (!imageBase64 || typeof imageBase64 !== 'string') {
            return res.status(400).json({ error: 'Missing imageBase64 data' });
        }
        if (imageBase64.length > MAX_BASE64_LENGTH) {
            return res.status(413).json({ error: 'Image exceeds the 10 MB size limit' });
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
        console.error('[OcrController] parseDiaryImage Error:', error.message);
        const msg = error?.message || '';
        if (msg.includes('leaked')) {
            return res.status(500).json({ error: 'AI API key rejected as leaked. Please update GEMINI_API_KEY.' });
        }
        if (msg.includes('quota') || msg.includes('429')) {
            return res.status(429).json({ error: 'API quota exceeded. Please try again shortly.' });
        }
        next(error);
    }
};
