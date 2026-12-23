const express = require('express');
const router = express.Router();
const aiController = require('./aiController');
const { protect } = require('../../middlewares/authMiddleware');
const { aiUserLimiter } = require('../../middlewares/rateLimiters');
const { validate } = require('../../middlewares/validate');
const { chatRequestSchema, translateRequestSchema } = require('../../validators/schemas');

// Preserves exact URLs POST /api/chat and POST /api/translate (plus /api/v1/* alias)
router.post('/chat', protect, aiUserLimiter, validate({ body: chatRequestSchema }), aiController.chat);
router.post('/translate', protect, aiUserLimiter, validate({ body: translateRequestSchema }), aiController.translate);

module.exports = router;
