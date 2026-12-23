const express = require('express');
const supabase = require('../config/supabase');
const { signupLimiter } = require('../middlewares/rateLimiters');
const { validate } = require('../middlewares/validate');
const { registerSupervisorSchema } = require('../validators/schemas');
const { logger } = require('../utils/logger');

const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/auth/register-supervisor
 * Public self-registration for new supervisors (Join Now flow).
 * Always creates a brand-new isolated organization and assigns 'supervisor'
 * strictly in server-controlled DB tables (profiles + user_roles).
 * Any client-supplied role or organization_id is completely ignored.
 */
router.post('/register-supervisor', signupLimiter, validate({ body: registerSupervisorSchema }), async (req, res) => {
    const { email, password, fullName, phone } = req.body || {};
    const log = req.log || logger;

    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
    const cleanPhone = typeof phone === 'string' && phone.trim() ? phone.trim().slice(0, 30) : null;

    if (!EMAIL_REGEX.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please provide a valid email address' });
    }
    if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (!cleanName || cleanName.length > 120) {
        return res.status(400).json({ error: 'Full name is required (max 120 characters)' });
    }

    let createdUserId = null;
    let createdOrgId = null;

    const rollback = async () => {
        if (createdOrgId) {
            const { error } = await supabase.from('organizations').delete().eq('id', createdOrgId);
            if (error) log.error({ err: error.message, orgId: createdOrgId }, 'AuthRoutes org rollback failed');
        }
        if (createdUserId) {
            const { error } = await supabase.auth.admin.deleteUser(createdUserId);
            if (error) log.error({ err: error.message, userId: createdUserId }, 'AuthRoutes user rollback failed');
        }
    };

    try {
        // 1. Create Supabase Auth user (do NOT store role/org in user_metadata as source of truth)
        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
            email: cleanEmail,
            password,
            email_confirm: true,
            user_metadata: {
                full_name: cleanName,
                phone: cleanPhone
            }
        });

        if (authError) {
            const msg = authError.message || 'Could not create account';
            const status = /already|exists|registered/i.test(msg) ? 409 : 400;
            return res.status(status).json({ error: msg });
        }

        createdUserId = authData.user.id;

        // 2. Always create a brand-new isolated organization for this supervisor
        const { data: org, error: orgError } = await supabase
            .from('organizations')
            .insert({
                name: `${cleanName}'s Organization`,
                owner_id: createdUserId
            })
            .select('id')
            .single();

        if (orgError || !org?.id) {
            log.error({ err: orgError?.message }, 'AuthRoutes organization creation failed');
            await rollback();
            return res.status(500).json({ error: 'Failed to initialize organization' });
        }

        createdOrgId = org.id;

        // 3. Upsert profile linked to the new organization
        const { error: profileError } = await supabase
            .from('profiles')
            .upsert(
                {
                    user_id: createdUserId,
                    full_name: cleanName,
                    phone: cleanPhone,
                    organization_id: createdOrgId
                },
                { onConflict: 'user_id' }
            );

        if (profileError) {
            log.error({ err: profileError.message }, 'AuthRoutes profile upsert failed');
            await rollback();
            return res.status(500).json({ error: 'Failed to initialize user profile' });
        }

        // 4. Assign 'supervisor' role in user_roles (and clear any default 'labour' role from DB trigger)
        const { error: roleError } = await supabase
            .from('user_roles')
            .upsert(
                { user_id: createdUserId, role: 'supervisor' },
                { onConflict: 'user_id,role' }
            );

        if (roleError) {
            log.error({ err: roleError.message }, 'AuthRoutes role assignment failed');
            await rollback();
            return res.status(500).json({ error: 'Failed to assign supervisor role' });
        }

        const { error: cleanupError } = await supabase
            .from('user_roles')
            .delete()
            .eq('user_id', createdUserId)
            .neq('role', 'supervisor');

        if (cleanupError) {
            log.warn({ err: cleanupError.message }, 'AuthRoutes default role cleanup warning');
        }

        return res.status(201).json({
            userId: createdUserId,
            organizationId: createdOrgId,
            message: 'Supervisor account created successfully'
        });
    } catch (error) {
        log.error({ err: error.message }, 'AuthRoutes register-supervisor unexpected error');
        await rollback();
        return res.status(500).json({ error: 'Failed to register supervisor account' });
    }
});

module.exports = router;
