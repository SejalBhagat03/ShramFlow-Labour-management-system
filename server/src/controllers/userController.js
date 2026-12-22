const supabase = require('../config/supabase');
const { clampPagination } = require('../utils/helpers');

/**
 * Get all users across all organizations (SuperAdmin only)
 */
exports.getAllUsers = async (req, res, next) => {
    try {
        const { page, limit, from, to } = clampPagination(req.query.page, req.query.limit, 50, 100);
        const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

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
        console.error('[UserController] Get All Users Error:', error.message);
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
            return res.status(400).json({ error: 'Invalid role' });
        }

        // Upsert new role using the real composite unique constraint (user_id, role),
        // then remove any other roles for that user so role changes replace instead of accumulate.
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
            console.warn('[UserController] Old role cleanup warning:', cleanupErr.message);
        }

        res.json({ message: `User role updated to ${role} successfully` });
    } catch (error) {
        console.error('[UserController] Update Role Error:', error.message);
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
            return res.status(400).json({ error: 'You cannot delete your own account' });
        }

        const { error: authErr } = await supabase.auth.admin.deleteUser(userId);
        if (authErr) throw authErr;

        res.json({ message: 'User deleted successfully' });
    } catch (error) {
        console.error('[UserController] Delete User Error:', error.message);
        next(error);
    }
};
