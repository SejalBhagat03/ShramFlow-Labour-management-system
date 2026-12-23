const express = require('express');
const router = express.Router();
const paymentController = require('../controllers/paymentController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { writeUserLimiter } = require('../middlewares/rateLimiters');
const { validate } = require('../middlewares/validate');
const {
    createOrderSchema,
    verifyPaymentSchema,
    createManualPaymentSchema,
    autoSettleSchema
} = require('../validators/schemas');

router.post('/create-order', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: createOrderSchema }), paymentController.createOrder);
router.post('/verify', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: verifyPaymentSchema }), paymentController.verifyPayment);
router.post('/manual', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: createManualPaymentSchema }), paymentController.createManualPayment);
router.post('/auto-settle', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: autoSettleSchema }), paymentController.autoSettlePayments);

module.exports = router;
