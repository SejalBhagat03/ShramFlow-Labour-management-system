const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { validate } = require('../middlewares/validate');
const { userIdParamSchema, updateUserRoleSchema } = require('../validators/schemas');

router.use(protect, authorize(['superadmin']));

router.get('/', userController.getAllUsers);
router.patch('/:userId/role', validate({ params: userIdParamSchema, body: updateUserRoleSchema }), userController.updateUserRole);
router.delete('/:userId', validate({ params: userIdParamSchema }), userController.deleteUser);

module.exports = router;
