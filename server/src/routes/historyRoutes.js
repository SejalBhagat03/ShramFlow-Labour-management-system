const express = require('express');
const router = express.Router();
const historyController = require('../controllers/historyController');
const { protect, authorize } = require('../middlewares/authMiddleware');

router.get('/:entityType/:entityId', protect, authorize(['supervisor', 'admin']), historyController.getEditHistory);

module.exports = router;
