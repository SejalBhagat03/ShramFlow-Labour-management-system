const express = require('express');
const router = express.Router();
const reconciliationController = require('../controllers/reconciliationController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { writeUserLimiter } = require('../middlewares/rateLimiters');
const { validate } = require('../middlewares/validate');
const { idParamSchema, applyReconciliationSchema } = require('../validators/schemas');

router.get('/report', protect, authorize(['supervisor', 'admin']), reconciliationController.getReconciliationReport);
router.post('/apply/:id', protect, authorize(['supervisor', 'admin']), writeUserLimiter, validate({ params: idParamSchema, body: applyReconciliationSchema }), reconciliationController.applyReconciliation);

module.exports = router;
