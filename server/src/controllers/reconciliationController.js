const reconciliationService = require('../services/reconciliationService');
const supabase = require('../config/supabase');
const { logAudit } = require('../utils/logger');

exports.getReconciliationReport = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        // Fetch pending claims (submitted status)
        const { data: claims, error } = await supabase
            .from('work_entries')
            .select('*, labourers(name), projects(name)')
            .eq('organization_id', req.orgId)
            .eq('status', 'submitted')
            .eq('is_deleted', false);

        if (error) throw error;

        if (!claims || claims.length === 0) {
            return res.json({ message: 'No pending claims found', results: [] });
        }

        // Analyze claims
        const reconciledData = await reconciliationService.reconcileClaims(claims, req.orgId);

        res.json({
            success: true,
            results: reconciledData
        });
    } catch (error) {
        console.error('[ReconciliationController] getReconciliationReport Error:', error.message);
        next(error);
    }
};

exports.applyReconciliation = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { id } = req.params;
        const { adjustedAmount, trustScore, flag } = req.body;

        const numericAdjusted = Number(adjustedAmount);
        if (!Number.isFinite(numericAdjusted) || numericAdjusted < 0) {
            return res.status(400).json({ error: 'adjustedAmount must be a non-negative number' });
        }

        const numericTrust = Number(trustScore);
        if (!Number.isFinite(numericTrust) || numericTrust < 0 || numericTrust > 100) {
            return res.status(400).json({ error: 'trustScore must be between 0 and 100' });
        }

        // Fetch existing entry to verify it is still 'submitted' and recalculate amount
        const { data: existing, error: fetchError } = await supabase
            .from('work_entries')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!existing) {
            return res.status(404).json({ error: 'Work entry not found' });
        }
        if (existing.status !== 'submitted') {
            return res.status(409).json({ error: `Only submitted claims can be reconciled (current status: ${existing.status})` });
        }

        const rate = Number(existing.rate_applied) || 0;
        const recalculatedAmount = rate > 0 ? Math.round(numericAdjusted * rate * 100) / 100 : existing.amount;
        const safeFlag = typeof flag === 'string' && flag.trim() ? flag.trim().slice(0, 200) : null;

        const { data, error } = await supabase
            .from('work_entries')
            .update({
                meters: numericAdjusted,
                work_done: numericAdjusted,
                amount: recalculatedAmount,
                flags: safeFlag ? [safeFlag, `TrustScore: ${numericTrust}`] : [`TrustScore: ${numericTrust}`],
                status: 'approved',
                approved_by: req.user.id,
                approved_at: new Date().toISOString()
            })
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('status', 'submitted')
            .select()
            .single();

        if (error) throw error;

        await logAudit({
            req,
            action: 'RECONCILE_APPROVE',
            entityType: 'WorkEntry',
            entityId: id,
            oldValue: existing,
            newValue: data
        });

        res.json({
            success: true,
            data,
            message: 'Claim reconciled and approved'
        });

    } catch (error) {
        console.error('[ReconciliationController] applyReconciliation Error:', error.message);
        next(error);
    }
};
