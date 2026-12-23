const express = require('express');
const router = express.Router();
const workController = require('../controllers/workController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { writeUserLimiter } = require('../middlewares/rateLimiters');
const { validate } = require('../middlewares/validate');
const {
    idParamSchema,
    workQuerySchema,
    createWorkEntrySchema,
    bulkCreateWorkEntriesSchema,
    updateWorkEntrySchema,
    updateWorkStatusSchema,
    acknowledgeWorkSchema,
    smartSplitSchema
} = require('../validators/schemas');

router.get('/', protect, authorize(['supervisor', 'labour']), validate({ query: workQuerySchema }), workController.getAllWorkEntries);
router.post('/', protect, authorize(['supervisor', 'labour']), writeUserLimiter, validate({ body: createWorkEntrySchema }), workController.createWorkEntry);
router.post('/bulk', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: bulkCreateWorkEntriesSchema }), workController.bulkCreateWorkEntries);
router.post('/undo', protect, authorize(['supervisor']), writeUserLimiter, workController.undoLastEntry);
router.get('/export-weekly', protect, authorize(['supervisor']), workController.exportWeeklyReport);
router.put('/:id', protect, authorize(['supervisor']), writeUserLimiter, validate({ params: idParamSchema, body: updateWorkEntrySchema }), workController.updateWorkEntry);
router.patch('/:id/status', protect, authorize(['supervisor']), writeUserLimiter, validate({ params: idParamSchema, body: updateWorkStatusSchema }), workController.updateWorkStatus);
router.post('/smart-split', protect, authorize(['supervisor']), validate({ body: smartSplitSchema }), workController.getSmartSplit);
router.delete('/:id', protect, authorize(['supervisor']), writeUserLimiter, validate({ params: idParamSchema }), workController.deleteWorkEntry);

// Acknowledgment Routes
router.get('/acknowledgments', protect, authorize(['supervisor', 'labour']), workController.getPendingAcknowledgments);
router.post('/acknowledgments/:id', protect, authorize(['labour']), writeUserLimiter, validate({ params: idParamSchema, body: acknowledgeWorkSchema }), workController.acknowledgeWork);

module.exports = router;
