const reconciliationService = require('../services/reconciliationService');
const supabase = require('../config/supabase');
const AppError = require('../core/AppError');
const { logAudit, logger } = require('../utils/logger');
const { calculateAmount } = require('../utils/helpers');

exports.getReconciliationReport = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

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

        const reconciledData = await reconciliationService.reconcileClaims(claims, req.orgId);

        res.json({
            success: true,
            results: reconciledData
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'Reconciliation getReport error');
        next(error);
    }
};

exports.applyReconciliation = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { id } = req.params;
        const { adjustedAmount, trustScore, flag } = req.body;

        const numericAdjusted = Number(adjustedAmount);
        if (!Number.isFinite(numericAdjusted) || numericAdjusted < 0) {
            return next(AppError.badRequest('adjustedAmount must be a non-negative number', 'INVALID_AMOUNT'));
        }

        const numericTrust = Number(trustScore);
        if (!Number.isFinite(numericTrust) || numericTrust < 0 || numericTrust > 100) {
            return next(AppError.badRequest('trustScore must be between 0 and 100', 'INVALID_TRUST_SCORE'));
        }

        const { data: existing, error: fetchError } = await supabase
            .from('work_entries')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!existing) {
            return next(AppError.notFound('Work entry not found'));
        }
        if (existing.status !== 'submitted') {
            return next(AppError.conflict(`Only submitted claims can be reconciled (current status: ${existing.status})`, 'INVALID_STATUS'));
        }

        const rate = Number(existing.rate_applied) || 0;
        const recalculatedAmount = rate > 0 ? calculateAmount(numericAdjusted, rate) : existing.amount;
        const safeFlag = typeof flag === 'string' && flag.trim() ? flag.trim().slice(0, 200) : null;

        const { data, error } = await supabase
            .from('work_entries')
            .update({
                meters: numericAdjusted,
                work_done: numericAdjusted,
                amount: recalculatedAmount,
                wage_amount: recalculatedAmount,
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
        (req.log || logger).error({ err: error.message }, 'Reconciliation apply error');
        next(error);
    }
};
