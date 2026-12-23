const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const AppError = require('../core/AppError');
const { protect, authorize } = require('../middlewares/authMiddleware');
const { logger } = require('../utils/logger');

/**
 * GET /api/audit
 * Fetch audit logs for the current organization
 */
router.get('/', protect, authorize(['supervisor']), async (req, res, next) => {
    try {
        const isSuperAdmin = Boolean(req.isSuperAdmin || req.userRoles?.includes('superadmin'));

        let query = supabase
            .from('audit_logs')
            .select('*, profiles(full_name)')
            .order('created_at', { ascending: false })
            .limit(100);

        if (!isSuperAdmin) {
            if (!req.orgId) {
                return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
            }
            query = query.eq('organization_id', req.orgId);
        }

        const { data, error } = await query;

        if (error) throw error;
        res.json(data);
    } catch (error) {
        (req.log || logger).error({ err: error }, 'Error fetching audit logs');
        next(error);
    }
});

module.exports = router;
