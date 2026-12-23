const supabase = require('../config/supabase');
const { logger } = require('../utils/logger');

/**
 * authMiddleware
 * Verifies the Supabase JWT from the Authorization header and resolves
 * organization_id and roles strictly from server-controlled database tables.
 * NEVER trusts user-writable auth.user_metadata for authorization or tenant scoping.
 */
exports.protect = async (req, res, next) => {
    try {
        let token;
        if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
            token = req.headers.authorization.slice(7).trim();
        }

        if (!token) {
            return res.status(401).json({ error: 'Not authorized, no token' });
        }

        // 1. Verify token with Supabase
        const { data: { user }, error: authError } = await supabase.auth.getUser(token);

        if (authError || !user) {
            return res.status(401).json({ error: 'Not authorized, invalid token' });
        }

        // 2. Fetch profile (organization_id) and roles from trusted DB tables in parallel
        const [profileResult, rolesResult] = await Promise.all([
            supabase
                .from('profiles')
                .select('organization_id')
                .eq('user_id', user.id)
                .maybeSingle(),
            supabase
                .from('user_roles')
                .select('role')
                .eq('user_id', user.id)
        ]);

        if (profileResult.error) {
            (req.log || logger).error({ err: profileResult.error.message }, 'AuthMiddleware profile fetch error');
            return res.status(500).json({ error: 'Failed to load user profile' });
        }

        if (rolesResult.error) {
            (req.log || logger).error({ err: rolesResult.error.message }, 'AuthMiddleware roles fetch error');
            return res.status(500).json({ error: 'Failed to load user roles' });
        }

        const roles = (rolesResult.data || []).map(r => r.role).filter(Boolean);
        const isSuperAdmin = roles.includes('superadmin');

        // 3. Resolve organization_id strictly from DB (superadmin may override via header/query)
        let orgId = profileResult.data?.organization_id || null;

        if (isSuperAdmin) {
            const requestedOrgId = req.headers['x-organization-id'] || req.query.organization_id;
            if (requestedOrgId && requestedOrgId !== 'null' && requestedOrgId !== 'undefined') {
                orgId = String(requestedOrgId);
            }
        }

        // 4. Fail closed: never assign a user to an arbitrary/oldest organization
        if ((!orgId || orgId === 'null' || orgId === 'undefined') && !isSuperAdmin) {
            return res.status(403).json({ error: 'User is not assigned to a valid organization' });
        }

        req.user = user;
        req.userRoles = roles;
        req.isSuperAdmin = isSuperAdmin;
        req.userRole = isSuperAdmin ? 'superadmin' : (roles[0] || null);
        req.orgId = orgId && orgId !== 'null' && orgId !== 'undefined' ? orgId : null;

        next();
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'AuthMiddleware critical error');
        res.status(401).json({ error: 'Not authorized' });
    }
};

/**
 * authorize
 * Restricts access strictly based on roles stored in public.user_roles.
 * @param {string[]} roles - Array of allowed roles
 */
exports.authorize = (roles) => {
    return async (req, res, next) => {
        try {
            if (!req.user?.id) {
                return res.status(401).json({ error: 'Not authorized' });
            }

            let userRoles = Array.isArray(req.userRoles) ? req.userRoles : null;
            if (!userRoles) {
                const { data, error } = await supabase
                    .from('user_roles')
                    .select('role')
                    .eq('user_id', req.user.id);

                if (error) {
                    (req.log || logger).error({ err: error.message }, 'Authorize role fetch error');
                    return res.status(500).json({ error: 'Failed to verify user role' });
                }

                userRoles = (data || []).map(r => r.role).filter(Boolean);
                req.userRoles = userRoles;
            }

            if (userRoles.includes('superadmin')) {
                return next();
            }

            const hasAllowedRole = userRoles.some(r => roles.includes(r));
            if (!hasAllowedRole) {
                return res.status(403).json({ error: 'User role is not authorized to access this route' });
            }

            next();
        } catch (error) {
            (req.log || logger).error({ err: error.message }, 'Authorize error');
            res.status(403).json({ error: 'Forbidden' });
        }
    };
};

/**
 * checkPermission
 * Fails closed because calling auth.uid()-based RPCs with the service role key returns NULL.
 * Pass explicit DB role checks via authorize() instead.
 */
exports.checkPermission = (permission) => {
    return (req, res) => {
        (req.log || logger).error({ permission }, 'CheckPermission denied: service-role RPC cannot resolve auth.uid()');
        return res.status(403).json({ error: `Not authorized: Missing permission '${permission}'` });
    };
};
