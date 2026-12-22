const express = require('express');
const router = express.Router();
const labourController = require('../controllers/labourController');
const { protect, authorize } = require('../middlewares/authMiddleware');
const supabase = require('../config/supabase');

/**
 * Proxy for creating labourer login accounts in Supabase Auth.
 * We now use the Supabase Admin Client directly from the server to bypass 
 * the need for deploying Edge Functions.
 */
router.post('/create-user', protect, authorize(['supervisor']), async (req, res) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { email, password, fullName, phone } = req.body;
        if (!email || !password || !fullName) {
            return res.status(400).json({ error: 'email, password, and fullName are required' });
        }
        if (typeof password !== 'string' || password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Always bind the new account to the authenticated caller's verified organization
        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: {
                full_name: fullName,
                phone: phone || null,
                organization_id: req.orgId,
                role: 'labour'
            }
        });

        if (authError) {
            console.error('[Labour Auth Create Error]:', authError.message);
            return res.status(400).json({ error: authError.message });
        }

        const userId = authData.user.id;

        // 2. Assign 'labour' role to the new user in the user_roles table
        const { error: roleError } = await supabase
            .from('user_roles')
            .upsert({ user_id: userId, role: 'labour' }, { onConflict: 'user_id,role' });

        if (roleError) {
            console.error('[Labour Role Assign Error]:', roleError.message);
            const { error: rollbackError } = await supabase.auth.admin.deleteUser(userId);
            if (rollbackError) {
                console.error('[Labour Auth Rollback Error]:', rollbackError.message);
            }
            return res.status(500).json({ error: 'Failed to assign labour role; account creation rolled back' });
        }

        // 3. Ensure profile is linked to the caller's verified organization
        const { error: profileError } = await supabase
            .from('profiles')
            .update({ organization_id: req.orgId, full_name: fullName })
            .eq('user_id', userId);

        if (profileError) {
            console.warn('[Labour Profile Link Warning]:', profileError.message);
        }

        res.status(201).json({
            userId,
            message: 'Labour account created successfully'
        });
    } catch (error) {
        console.error('[Labour User Creation Error]:', error.message);
        res.status(500).json({ error: 'Failed to create labour account' });
    }
});

// Standard CRUD Routes
router.get('/', protect, authorize(['supervisor']), labourController.getAllLabourers);
router.get('/:id', protect, authorize(['supervisor', 'labour']), labourController.getLabourerById);
router.get('/:id/balance', protect, authorize(['supervisor', 'labour']), labourController.getLabourBalance);
router.get('/:id/stats', protect, authorize(['supervisor', 'labour']), labourController.getLabourStats);
router.post('/', protect, authorize(['supervisor']), labourController.createLabourer);
router.patch('/:id', protect, authorize(['supervisor']), labourController.updateLabourer);
router.get('/:id/history', protect, authorize(['supervisor']), labourController.getWorkHistory);
router.get('/:id/ledger', protect, authorize(['supervisor', 'labour']), labourController.getLedger);
router.delete('/:id', protect, authorize(['supervisor']), labourController.deleteLabourer);

module.exports = router;
