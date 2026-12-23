const express = require('express');
const router = express.Router();
const labourController = require('../controllers/labourController');
const AppError = require('../core/AppError');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { writeUserLimiter } = require('../middlewares/rateLimiters');
const { validate } = require('../middlewares/validate');
const {
    idParamSchema,
    createLabourUserSchema,
    createLabourerSchema,
    updateLabourerSchema
} = require('../validators/schemas');
const supabase = require('../config/supabase');
const { logger } = require('../utils/logger');

/**
 * Proxy for creating labourer login accounts in Supabase Auth.
 * Binds new account strictly to req.orgId and 'labour' role in server-controlled DB tables
 * (never writes role or organization_id into user-editable user_metadata).
 */
router.post('/create-user', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: createLabourUserSchema }), async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { email, password, fullName, phone } = req.body;

        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: {
                full_name: fullName,
                phone: phone || null
            }
        });

        if (authError) {
            (req.log || logger).warn({ err: authError.message }, 'Labour auth account creation rejected');
            const msg = authError.message || 'Could not create labour account';
            const status = /already|exists|registered/i.test(msg) ? 409 : 400;
            return next(new AppError(msg, status, status === 409 ? 'CONFLICT' : 'AUTH_CREATE_FAILED'));
        }

        const userId = authData.user.id;

        const { error: roleError } = await supabase
            .from('user_roles')
            .upsert({ user_id: userId, role: 'labour' }, { onConflict: 'user_id,role' });

        if (roleError) {
            (req.log || logger).error({ err: roleError.message, userId }, 'Labour role assign failed; rolling back auth user');
            const { error: rollbackError } = await supabase.auth.admin.deleteUser(userId);
            if (rollbackError) {
                (req.log || logger).error({ err: rollbackError.message, userId }, 'Labour auth rollback failed');
            }
            return next(new AppError('Failed to assign labour role; account creation rolled back', 500, 'ROLE_ASSIGN_FAILED'));
        }

        const { error: profileError } = await supabase
            .from('profiles')
            .update({ organization_id: req.orgId, full_name: fullName })
            .eq('user_id', userId);

        if (profileError) {
            (req.log || logger).warn({ err: profileError.message, userId }, 'Labour profile link warning');
        }

        res.status(201).json({
            userId,
            message: 'Labour account created successfully'
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'Labour user creation error');
        next(new AppError('Failed to create labour account', 500, 'LABOUR_CREATE_FAILED'));
    }
});

// Standard CRUD Routes
router.get('/', protect, authorize(['supervisor']), labourController.getAllLabourers);
router.get('/:id', protect, authorize(['supervisor', 'labour']), validate({ params: idParamSchema }), labourController.getLabourerById);
router.get('/:id/balance', protect, authorize(['supervisor', 'labour']), validate({ params: idParamSchema }), labourController.getLabourBalance);
router.get('/:id/stats', protect, authorize(['supervisor', 'labour']), validate({ params: idParamSchema }), labourController.getLabourStats);
router.post('/', protect, authorize(['supervisor']), writeUserLimiter, validate({ body: createLabourerSchema }), labourController.createLabourer);
router.patch('/:id', protect, authorize(['supervisor']), writeUserLimiter, validate({ params: idParamSchema, body: updateLabourerSchema }), labourController.updateLabourer);
router.get('/:id/history', protect, authorize(['supervisor']), validate({ params: idParamSchema }), labourController.getWorkHistory);
router.get('/:id/ledger', protect, authorize(['supervisor', 'labour']), validate({ params: idParamSchema }), labourController.getLedger);
router.delete('/:id', protect, authorize(['supervisor']), writeUserLimiter, validate({ params: idParamSchema }), labourController.deleteLabourer);

module.exports = router;
