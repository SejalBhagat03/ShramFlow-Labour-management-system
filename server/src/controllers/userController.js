const supabase = require('../config/supabase');
const AppError = require('../core/AppError');
const { clampPagination } = require('../utils/helpers');
const { logger } = require('../utils/logger');
const { sanitizeSearchTerm } = require('../validators/schemas');

/**
 * Get all users across all organizations (SuperAdmin only)
 */
exports.getAllUsers = async (req, res, next) => {
    try {
        const { page, limit, from, to } = clampPagination(req.query.page, req.query.limit, 50, 100);
        const search = sanitizeSearchTerm(req.query.search || '');

        let query = supabase
            .from('profiles')
            .select(`
                user_id,
                full_name,
                email,
                organization_id,
                created_at,
                user_roles (role)
            `, { count: 'exact' });

        if (search) {
            query = query.ilike('full_name', `%${search}%`);
        }

        const { data, count, error } = await query
            .range(from, to)
            .order('created_at', { ascending: false });

        if (error) throw error;

        res.json({
            users: (data || []).map(u => ({
                id: u.user_id,
                name: u.full_name || 'Unnamed User',
                email: u.email || null,
                role: u.user_roles?.[0]?.role || 'labour',
                organization_id: u.organization_id,
                created_at: u.created_at
            })),
            pagination: {
                total: count || 0,
                page,
                limit,
                totalPages: Math.ceil((count || 0) / limit)
            }
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'UserController getAllUsers error');
        next(error);
    }
};

/**
 * Update user role (SuperAdmin only)
 * Updates strictly in public.user_roles (source of truth for authorization).
 */
exports.updateUserRole = async (req, res, next) => {
    try {
        const { userId } = req.params;
        const { role } = req.body;

        if (!['superadmin', 'supervisor', 'labour'].includes(role)) {
            return next(AppError.badRequest('Invalid role', 'INVALID_ROLE'));
        }

        const { error: upsertErr } = await supabase
            .from('user_roles')
            .upsert({ user_id: userId, role }, { onConflict: 'user_id,role' });

        if (upsertErr) throw upsertErr;

        const { error: cleanupErr } = await supabase
            .from('user_roles')
            .delete()
            .eq('user_id', userId)
            .neq('role', role);

        if (cleanupErr) {
            (req.log || logger).warn({ err: cleanupErr.message, userId }, 'Old role cleanup warning');
        }

        res.json({ message: `User role updated to ${role} successfully` });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'UserController updateUserRole error');
        next(error);
    }
};

/**
 * Delete user (SuperAdmin only)
 */
exports.deleteUser = async (req, res, next) => {
    try {
        const { userId } = req.params;

        if (userId === req.user.id) {
            return next(AppError.badRequest('You cannot delete your own account', 'SELF_DELETE_FORBIDDEN'));
        }

        const { error: authErr } = await supabase.auth.admin.deleteUser(userId);
        if (authErr) throw authErr;

        res.json({ message: 'User deleted successfully' });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'UserController deleteUser error');
        next(error);
    }
};
