const { aiService } = require('./aiService');
const { logger } = require('../../utils/logger');

exports.chat = async (req, res, next) => {
    try {
        const { messages, language } = req.body;
        const result = await aiService.chat({
            messages,
            language,
            userRole: req.userRole || 'labour',
            log: req.log || logger
        });
        return res.json(result);
    } catch (error) {
        (req.log || logger).error({ err: error?.message, code: error?.code }, 'Chat AI error');
        return next(error);
    }
};

exports.translate = async (req, res, next) => {
    try {
        const { text, targetLang } = req.body;
        if (!text.trim()) {
            return res.json({ translatedText: '' });
        }

        const result = await aiService.translate({
            text,
            targetLang,
            log: req.log || logger
        });

        if (result.unavailable) {
            return res.status(503).json({
                error: 'Translation service unavailable',
                translatedText: result.translatedText,
                isFallback: true
            });
        }

        return res.json({
            translatedText: result.translatedText,
            isFallback: result.isFallback
        });
    } catch (error) {
        (req.log || logger).error({ err: error?.message, code: error?.code }, 'Translation route error');
        return next(error);
    }
};
