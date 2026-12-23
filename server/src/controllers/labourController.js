const supabase = require('../config/supabase');
const labourService = require('../services/labourService');
const baseService = require('../services/baseService');
const AppError = require('../core/AppError');
const { logAudit, logger } = require('../utils/logger');
const { clampPagination, pickFields } = require('../utils/helpers');
const { sanitizeSearchTerm } = require('../validators/schemas');

const LABOURER_ALLOWED_FIELDS = [
    'name',
    'name_hindi',
    'phone',
    'role',
    'trade',
    'daily_rate',
    'rate_per_meter',
    'status',
    'location',
    'user_id'
];

function isPrivilegedRole(req) {
    const roles = req.userRoles || [];
    return Boolean(req.isSuperAdmin || roles.includes('superadmin') || roles.includes('admin') || roles.includes('supervisor'));
}

async function ensureLabourAccess(req, labourerId) {
    const { data: labour, error } = await supabase
        .from('labourers')
        .select('*')
        .eq('id', labourerId)
        .eq('organization_id', req.orgId)
        .eq('is_deleted', false)
        .maybeSingle();

    if (error) throw error;
    if (!labour) {
        return { errorStatus: 404, errorMessage: 'Labourer not found' };
    }

    if (!isPrivilegedRole(req) && labour.user_id !== req.user.id) {
        return { errorStatus: 403, errorMessage: 'Not authorized to access this labourer record' };
    }

    return { labour };
}

exports.getAllLabourers = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { page, limit, from, to } = clampPagination(req.query.page, req.query.limit, 10, 200);
        const search = sanitizeSearchTerm(req.query.search || '');

        let query = supabase
            .from('labourers')
            .select('*', { count: 'exact' })
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .order('name', { ascending: true })
            .range(from, to);

        if (search) {
            query = query.ilike('name', `%${search}%`);
        }

        const { data, error, count } = await query;

        if (error) throw error;

        res.json({
            data,
            pagination: {
                total: count || 0,
                page,
                limit,
                totalPages: Math.ceil((count || 0) / limit)
            }
        });
    } catch (error) {
        next(error);
    }
};

exports.getLabourerById = async (req, res, next) => {
    try {
        const access = await ensureLabourAccess(req, req.params.id);
        if (access.errorStatus) {
            return next(new AppError(access.errorMessage, access.errorStatus));
        }
        res.json(access.labour);
    } catch (error) {
        next(error);
    }
};

exports.getLabourBalance = async (req, res, next) => {
    try {
        const access = await ensureLabourAccess(req, req.params.id);
        if (access.errorStatus) {
            return next(new AppError(access.errorMessage, access.errorStatus));
        }
        const balance = await labourService.getLabourBalance(req.params.id, req.orgId);
        res.json(balance);
    } catch (error) {
        next(error);
    }
};

exports.getLabourStats = async (req, res, next) => {
    try {
        const access = await ensureLabourAccess(req, req.params.id);
        if (access.errorStatus) {
            return next(new AppError(access.errorMessage, access.errorStatus));
        }

        const { data, error } = await supabase.rpc('get_labour_stats', {
            labour_uuid: req.params.id
        });

        if (error) throw error;
        res.json(data || { total_earned: 0, total_paid: 0 });
    } catch (error) {
        next(error);
    }
};

exports.createLabourer = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const payload = pickFields(req.body, LABOURER_ALLOWED_FIELDS);
        if (!payload.name || typeof payload.name !== 'string' || !payload.name.trim()) {
            return next(AppError.badRequest('Labourer name is required'));
        }

        const dailyRate = Number.parseFloat(payload.daily_rate ?? 0);
        const ratePerMeter = Number.parseFloat(payload.rate_per_meter ?? 0);
        if (!Number.isFinite(dailyRate) || dailyRate < 0 || !Number.isFinite(ratePerMeter) || ratePerMeter < 0) {
            return next(AppError.badRequest('Rates must be non-negative numbers'));
        }

        const { data, error } = await supabase
            .from('labourers')
            .insert({
                ...payload,
                name: payload.name.trim(),
                organization_id: req.orgId,
                supervisor_id: req.user.id,
                daily_rate: dailyRate,
                rate_per_meter: ratePerMeter
            })
            .select()
            .single();

        if (error) {
            (req.log || logger).error({ err: error.message }, 'Create labourer DB error');
            throw error;
        }

        await logAudit({
            req,
            action: 'CREATE',
            entityType: 'Labourer',
            entityId: data.id,
            newValue: data
        });

        res.status(201).json(data);
    } catch (error) {
        next(error);
    }
};

exports.updateLabourer = async (req, res, next) => {
    try {
        const { id } = req.params;
        const updates = pickFields(req.body, LABOURER_ALLOWED_FIELDS.filter(f => f !== 'user_id'));

        if (Object.keys(updates).length === 0) {
            return next(AppError.badRequest('No valid fields provided for update'));
        }
        if (updates.daily_rate !== undefined) {
            const val = Number.parseFloat(updates.daily_rate);
            if (!Number.isFinite(val) || val < 0) {
                return next(AppError.badRequest('daily_rate must be a non-negative number'));
            }
            updates.daily_rate = val;
        }
        if (updates.rate_per_meter !== undefined) {
            const val = Number.parseFloat(updates.rate_per_meter);
            if (!Number.isFinite(val) || val < 0) {
                return next(AppError.badRequest('rate_per_meter must be a non-negative number'));
            }
            updates.rate_per_meter = val;
        }

        const { data, error } = await supabase
            .from('labourers')
            .update(updates)
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .select()
            .single();

        if (error) throw error;

        await logAudit({
            req,
            action: 'UPDATE',
            entityType: 'Labourer',
            entityId: id,
            newValue: data
        });

        res.json(data);
    } catch (error) {
        next(error);
    }
};

exports.getWorkHistory = async (req, res, next) => {
    try {
        const access = await ensureLabourAccess(req, req.params.id);
        if (access.errorStatus) {
            return next(new AppError(access.errorMessage, access.errorStatus));
        }

        const { data, error } = await supabase
            .from('work_entries')
            .select('*')
            .eq('labourer_id', req.params.id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .order('date', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (error) {
        next(error);
    }
};

exports.getLedger = async (req, res, next) => {
    try {
        const access = await ensureLabourAccess(req, req.params.id);
        if (access.errorStatus) {
            return next(new AppError(access.errorMessage, access.errorStatus));
        }
        const ledger = await labourService.getLabourLedger(req.params.id, req.orgId);
        res.json(ledger);
    } catch (error) {
        next(error);
    }
};

/**
 * deleteLabourer (Soft Delete)
 */
exports.deleteLabourer = async (req, res, next) => {
    try {
        const { id } = req.params;

        const labour = await baseService.moveToTrash({
            table: 'labourers',
            id,
            orgId: req.orgId,
            userId: req.user.id
        });

        // Cascading soft delete for work entries
        const { error: cascadeError } = await supabase
            .from('work_entries')
            .update({ is_deleted: true, deleted_at: new Date().toISOString() })
            .eq('labourer_id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false);

        if (cascadeError) {
            (req.log || logger).error({ err: cascadeError.message, labourerId: id }, 'LabourController cascade soft-delete failed');
        }

        await logAudit({
            req,
            action: 'DELETE',
            entityType: 'Labourer',
            entityId: id,
            newValue: { ...labour, is_deleted: true }
        });

        res.json({ message: 'Labourer moved to Recycle Bin' });
    } catch (error) {
        next(error);
    }
};
