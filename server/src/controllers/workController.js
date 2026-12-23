const supabase = require('../config/supabase');
const AppError = require('../core/AppError');
const { logAudit, logger } = require('../utils/logger');
const { sanitizeSearchTerm } = require('../validators/schemas');
const baseService = require('../services/baseService');
const equiflowService = require('../services/equiflowService');
const {
    getISTDateString,
    escapeCsvCell,
    clampPagination,
    parsePositiveAmount,
    toPaise,
    fromPaise,
    calculateAmount,
    parseIdempotencyKey,
    extractIdempotencyKey,
    extractExpectedUpdatedAt,
    pickFields
} = require('../utils/helpers');

const MAX_BULK_ENTRIES = 200;

async function findOrgLabourer(labourerId, orgId) {
    const { data, error } = await supabase
        .from('labourers')
        .select('id, user_id, rate_per_meter, organization_id')
        .eq('id', labourerId)
        .eq('organization_id', orgId)
        .eq('is_deleted', false)
        .maybeSingle();
    if (error) throw error;
    return data;
}

async function findOrgProject(projectId, orgId) {
    const { data, error } = await supabase
        .from('projects')
        .select('id, default_rate, rate_type, organization_id, is_deleted')
        .eq('id', projectId)
        .eq('organization_id', orgId)
        .maybeSingle();
    if (error) throw error;
    if (!data || data.is_deleted === true) return null;
    return data;
}

async function findExistingWorkEntryByKey(orgId, idempotencyKey) {
    const { data, error } = await supabase
        .from('work_entries')
        .select('*')
        .eq('organization_id', orgId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
    if (error) throw error;
    return data;
}

function isMissingColumnError(error) {
    return error?.code === '42703' || error?.code === 'PGRST204';
}

const WORK_ENTRY_CREATE_FIELDS = [
    'labourer_id',
    'project_id',
    'date',
    'task_type',
    'meters',
    'work_done',
    'hours',
    'rate_applied',
    'amount',
    'location',
    'description',
    'photo_url',
    'before_photo_url',
    'after_photo_url'
];

const WORK_ENTRY_UPDATE_FIELDS = [
    'project_id',
    'date',
    'task_type',
    'meters',
    'work_done',
    'hours',
    'rate_applied',
    'amount',
    'location',
    'description'
];

const ALLOWED_STATUS_TRANSITIONS = {
    draft: new Set(['submitted', 'pending', 'approved', 'rejected']),
    pending: new Set(['approved', 'rejected']),
    submitted: new Set(['approved', 'rejected']),
    approved: new Set(['rejected']), // 'paid' is only set through payment settlement
    rejected: new Set(['pending', 'approved']),
    paid: new Set([])
};

function isPrivilegedUser(req) {
    const roles = req.userRoles || [];
    return Boolean(req.isSuperAdmin || roles.includes('superadmin') || roles.includes('admin') || roles.includes('supervisor'));
}

exports.getAllWorkEntries = async (req, res, next) => {
    try {
        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { page, limit, from, to } = clampPagination(
            req.validatedQuery?.page ?? req.query.page,
            req.validatedQuery?.limit ?? req.query.limit,
            10,
            200
        );
        const status = req.validatedQuery?.status ?? req.query.status;
        let { labourer_id } = req.validatedQuery || req.query;
        const search = sanitizeSearchTerm(req.validatedQuery?.search ?? req.query.search ?? '');

        // Non-privileged (labour) users may only read their own work entries
        if (!isPrivilegedUser(req)) {
            const { data: ownLabourer, error: labErr } = await supabase
                .from('labourers')
                .select('id')
                .eq('user_id', req.user.id)
                .eq('organization_id', req.orgId)
                .eq('is_deleted', false)
                .maybeSingle();

            if (labErr) throw labErr;
            if (!ownLabourer) {
                return res.json({ data: [], pagination: { total: 0, page, limit, totalPages: 0 } });
            }
            if (labourer_id && labourer_id !== ownLabourer.id) {
                return next(AppError.forbidden('Not authorized to view another labourer’s work entries'));
            }
            labourer_id = ownLabourer.id;
        }

        let query = supabase
            .from('work_entries')
            .select('*, labourer:labourers(*), project:projects(*)', { count: 'exact' })
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .order('date', { ascending: false });

        if (status) {
            query = query.eq('status', status);
        }
        if (labourer_id) {
            query = query.eq('labourer_id', labourer_id);
        }
        if (search) {
            query = query.or(`task_type.ilike.%${search}%,description.ilike.%${search}%`);
        }

        const { data, error, count } = await query.range(from, to);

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

/**
 * detectAnomalies
 * Scoped strictly to orgId and non-deleted records.
 */
const detectAnomalies = async (entry, orgId) => {
    const flags = [];
    const { labourer_id, project_id, date, meters, work_done } = entry;
    const workValue = Number(work_done || meters || 0);

    try {
        if (project_id) {
            const { data: project } = await supabase
                .from('projects')
                .select('total_work_target, total_work_done')
                .eq('id', project_id)
                .eq('organization_id', orgId)
                .maybeSingle();

            if (project && project.total_work_target > 0) {
                if ((Number(project.total_work_done) + workValue) > project.total_work_target) {
                    flags.push('CRITICAL_TARGET_EXCEEDED');
                }
            }
        }

        const { data: sameDayEntries } = await supabase
            .from('work_entries')
            .select('project_id, work_done, meters')
            .eq('organization_id', orgId)
            .eq('labourer_id', labourer_id)
            .eq('date', date)
            .eq('is_deleted', false);

        if (sameDayEntries && sameDayEntries.length > 0) {
            const totalWorkToday = sameDayEntries.reduce((sum, e) => sum + Number(e.work_done || e.meters || 0), 0) + workValue;
            if (totalWorkToday > 20) {
                flags.push('IMPROBABLE_DAILY_TOTAL');
            }
            const projectCount = new Set([...sameDayEntries.map(e => e.project_id), project_id]).size;
            if (projectCount > 2) {
                flags.push('LOGISTICS_ANOMALY');
            }
        }

        const { data: history } = await supabase
            .from('work_entries')
            .select('work_done, meters')
            .eq('organization_id', orgId)
            .eq('labourer_id', labourer_id)
            .eq('is_deleted', false)
            .order('created_at', { ascending: false })
            .limit(20);

        if (history && history.length >= 5) {
            const values = history.map(h => Number(h.work_done || h.meters || 0));
            const mean = values.reduce((a, b) => a + b, 0) / values.length;
            const stdDev = Math.sqrt(values.map(x => Math.pow(x - mean, 2)).reduce((a, b) => a + b, 0) / values.length);

            if (stdDev > 0) {
                const zScore = (workValue - mean) / stdDev;
                if (zScore > 2.5) flags.push('STATISTICAL_OUTLIER_HIGH');
            } else if (workValue > mean * 2 && mean > 0) {
                flags.push('ANOMALY_VS_CONSISTENCY');
            }
        }

        const isDuplicate = sameDayEntries?.some(e =>
            e.project_id === project_id &&
            Number(e.work_done || e.meters) === workValue
        );
        if (isDuplicate) flags.push('DUPLICATE_ENTRY');

    } catch (e) {
        logger.warn({ err: e.message }, 'AnomalyDetection engine failed');
    }

    return flags;
};

exports.createWorkEntry = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { key: idempotencyKey, error: idemError } = extractIdempotencyKey(req, req.body?.idempotency_key);
        if (idemError) {
            return next(AppError.badRequest(idemError, 'INVALID_IDEMPOTENCY_KEY'));
        }

        if (idempotencyKey) {
            try {
                const existing = await findExistingWorkEntryByKey(req.orgId, idempotencyKey);
                if (existing) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json(existing);
                }
            } catch (lookupErr) {
                if (isMissingColumnError(lookupErr)) {
                    return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
                }
                throw lookupErr;
            }
        }

        const payload = pickFields(req.body, WORK_ENTRY_CREATE_FIELDS);
        const isSelfSubmit = !isPrivilegedUser(req);
        let targetLabourer = null;

        // Non-privileged (labour) users may only submit claims for their own record as 'submitted'
        if (isSelfSubmit) {
            const { data: ownLabourer, error: labErr } = await supabase
                .from('labourers')
                .select('id, user_id, rate_per_meter, organization_id')
                .eq('user_id', req.user.id)
                .eq('organization_id', req.orgId)
                .eq('is_deleted', false)
                .maybeSingle();

            if (labErr) throw labErr;
            if (!ownLabourer) {
                return next(AppError.forbidden('No labourer profile linked to this account'));
            }
            targetLabourer = ownLabourer;
            payload.labourer_id = ownLabourer.id;
            delete payload.amount;
            delete payload.rate_applied;
        }

        const { labourer_id, project_id, date, meters, work_done, rate_applied, amount } = payload;

        if (!labourer_id || !date || (meters === undefined && work_done === undefined) || (!meters && !work_done)) {
            return next(AppError.badRequest('Missing required fields: labourer_id, date, work_done', 'MISSING_FIELDS'));
        }

        if (!targetLabourer) {
            targetLabourer = await findOrgLabourer(labourer_id, req.orgId);
            if (!targetLabourer) {
                return next(AppError.notFound('Labourer not found in this organization'));
            }
        }

        let project = null;
        if (project_id) {
            project = await findOrgProject(project_id, req.orgId);
            if (!project) {
                return next(AppError.notFound('Project not found in this organization'));
            }
        }

        const workVolume = Number(work_done ?? meters);
        if (!Number.isFinite(workVolume) || workVolume <= 0) {
            return next(AppError.badRequest('Work volume (meters/work_done) must be a positive number'));
        }

        const hasExplicitAmount = !isSelfSubmit && amount !== undefined && amount !== null && amount !== '';
        let overrideAmount = null;
        if (hasExplicitAmount) {
            const parsed = parsePositiveAmount(amount);
            if (parsed === null) {
                return next(AppError.badRequest('amount must be a positive number'));
            }
            overrideAmount = fromPaise(toPaise(parsed));
        }

        let clientRate = null;
        if (!isSelfSubmit && rate_applied !== undefined && rate_applied !== null && rate_applied !== '') {
            clientRate = parsePositiveAmount(rate_applied);
            if (clientRate === null) {
                return next(AppError.badRequest('rate_applied must be a positive number'));
            }
        }

        const projectDefaultRate = parsePositiveAmount(project?.default_rate);
        const labourerRate = parsePositiveAmount(targetLabourer?.rate_per_meter);
        const effectiveRate = isSelfSubmit
            ? (labourerRate || projectDefaultRate || 0)
            : (clientRate || projectDefaultRate || labourerRate || 0);

        const computedAmount = calculateAmount(workVolume, effectiveRate);
        if (computedAmount === null) {
            return next(AppError.badRequest('Calculated amount is invalid or out of range'));
        }

        const finalAmount = hasExplicitAmount ? overrideAmount : computedAmount;
        const isAmountOverride = hasExplicitAmount && toPaise(overrideAmount) !== toPaise(computedAmount);

        const flags = await detectAnomalies({ ...payload, amount: finalAmount, meters: workVolume }, req.orgId);

        const insertPayload = {
            ...payload,
            supervisor_id: req.user.id,
            amount: finalAmount,
            wage_amount: finalAmount,
            rate_applied: effectiveRate > 0 ? effectiveRate : null,
            status: isSelfSubmit ? 'submitted' : 'pending',
            organization_id: req.orgId,
            flags
        };
        if (idempotencyKey) {
            insertPayload.idempotency_key = idempotencyKey;
        }

        const { data, error } = await supabase
            .from('work_entries')
            .insert(insertPayload)
            .select()
            .single();

        if (error) {
            if (error.code === '23505' && idempotencyKey) {
                const existing = await findExistingWorkEntryByKey(req.orgId, idempotencyKey);
                if (existing) {
                    res.set('X-Idempotent-Replay', 'true');
                    return res.status(200).json(existing);
                }
            }
            if (isMissingColumnError(error) && idempotencyKey) {
                return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
            }
            throw error;
        }

        if (project_id) {
            const { error: statErr } = await supabase.rpc('update_project_stats', { _project_id: project_id });
            if (statErr) {
                (req.log || logger).warn({ err: statErr.message, projectId: project_id }, 'update_project_stats failed');
            }
        }

        await logAudit({
            req,
            action: isAmountOverride ? 'CREATE_WITH_AMOUNT_OVERRIDE' : 'CREATE',
            entityType: 'WorkEntry',
            entityId: data.id,
            newValue: isAmountOverride
                ? {
                    ...data,
                    amount_override: true,
                    computed_amount: computedAmount,
                    override_amount: finalAmount
                }
                : data
        });

        res.status(201).json(data);
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController createWorkEntry error');
        next(error);
    }
};

/**
 * bulkCreateWorkEntries
 * Enforces batch size limits, allowlisted fields, org ownership on labourers/projects,
 * server-side paise calculations, and stable per-row idempotency keys.
 */
exports.bulkCreateWorkEntries = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { key: batchKey, error: batchKeyErr } = extractIdempotencyKey(req, req.body?.idempotency_key);
        if (batchKeyErr) {
            return next(AppError.badRequest(batchKeyErr, 'INVALID_IDEMPOTENCY_KEY'));
        }

        const { entries } = req.body;
        if (!Array.isArray(entries) || entries.length === 0) {
            return next(AppError.badRequest('Invalid or empty entries array'));
        }
        if (entries.length > MAX_BULK_ENTRIES) {
            return next(AppError.badRequest(`Bulk upload exceeds limit of ${MAX_BULK_ENTRIES} entries`));
        }

        // Derive stable per-row idempotency keys and validate uniqueness within batch
        const rowKeys = [];
        const seenKeys = new Set();
        for (let idx = 0; idx < entries.length; idx++) {
            const rawEntry = entries[idx];
            const derivedRaw = rawEntry?.idempotency_key !== undefined
                ? rawEntry.idempotency_key
                : (batchKey ? `${batchKey}:${idx}` : null);
            const { key: rowKey, error: rowKeyErr } = parseIdempotencyKey(derivedRaw);
            if (rowKeyErr) {
                return next(AppError.badRequest(`Entry ${idx}: ${rowKeyErr}`, 'INVALID_IDEMPOTENCY_KEY'));
            }
            if (rowKey) {
                if (seenKeys.has(rowKey)) {
                    return next(AppError.badRequest(`Duplicate idempotency key '${rowKey}' inside bulk request`, 'DUPLICATE_IDEMPOTENCY_KEY'));
                }
                seenKeys.add(rowKey);
            }
            rowKeys.push(rowKey);
        }

        // Validate all unique labourer_ids belong to this organization (batch query)
        const labourerIds = [...new Set(entries.map(e => e?.labourer_id).filter(Boolean))];
        if (labourerIds.length === 0) {
            return next(AppError.badRequest('Every entry requires labourer_id and date'));
        }
        const { data: orgLabourers, error: lError } = await supabase
            .from('labourers')
            .select('id, rate_per_meter')
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .in('id', labourerIds);

        if (lError) throw lError;
        const labourerRates = new Map();
        (orgLabourers || []).forEach(l => labourerRates.set(l.id, parsePositiveAmount(l.rate_per_meter)));
        for (const id of labourerIds) {
            if (!labourerRates.has(id)) {
                return next(AppError.notFound(`Labourer ${id} not found in this organization`));
            }
        }

        // Validate all unique project_ids belong to this organization (batch query)
        const projectIds = [...new Set(entries.map(e => e?.project_id).filter(Boolean))];
        const projectRates = new Map();
        if (projectIds.length > 0) {
            const { data: projects, error: pError } = await supabase
                .from('projects')
                .select('id, default_rate, is_deleted')
                .eq('organization_id', req.orgId)
                .in('id', projectIds);

            if (pError) throw pError;
            (projects || [])
                .filter(p => p.is_deleted !== true)
                .forEach(p => projectRates.set(p.id, parsePositiveAmount(p.default_rate)));
            for (const pId of projectIds) {
                if (!projectRates.has(pId)) {
                    return next(AppError.notFound(`Project ${pId} not found in this organization`));
                }
            }
        }

        // Pre-fetch existing rows matching any provided per-row idempotency keys
        const existingByKey = new Map();
        const nonNullKeys = rowKeys.filter(Boolean);
        if (nonNullKeys.length > 0) {
            const { data: existingRows, error: exErr } = await supabase
                .from('work_entries')
                .select('*')
                .eq('organization_id', req.orgId)
                .in('idempotency_key', nonNullKeys);

            if (exErr) {
                if (isMissingColumnError(exErr)) {
                    return next(AppError.serviceUnavailable('Idempotency migration not applied. Run 20261223_offline_idempotency_and_integrity.sql first.', 'MIGRATION_REQUIRED'));
                }
                throw exErr;
            }
            (existingRows || []).forEach(r => existingByKey.set(r.idempotency_key, r));
        }

        const resolvedByIndex = new Array(entries.length).fill(null);
        const toInsert = [];
        const insertMeta = [];

        for (let idx = 0; idx < entries.length; idx++) {
            const rawEntry = entries[idx];
            const rowKey = rowKeys[idx];

            if (rowKey && existingByKey.has(rowKey)) {
                resolvedByIndex[idx] = existingByKey.get(rowKey);
                continue;
            }

            const entry = pickFields(rawEntry, WORK_ENTRY_CREATE_FIELDS);
            if (!entry.labourer_id || !entry.date) {
                return next(AppError.badRequest('Every entry requires labourer_id and date'));
            }

            const workVolume = Number(entry.work_done ?? entry.meters ?? 0);
            if (!Number.isFinite(workVolume) || workVolume < 0) {
                return next(AppError.badRequest('Invalid work volume in bulk entry'));
            }

            let clientRate = null;
            if (entry.rate_applied !== undefined && entry.rate_applied !== null && entry.rate_applied !== '') {
                clientRate = parsePositiveAmount(entry.rate_applied);
                if (clientRate === null) {
                    return next(AppError.badRequest(`Entry ${idx}: rate_applied must be a positive number`));
                }
            }

            const finalRate = clientRate || projectRates.get(entry.project_id) || labourerRates.get(entry.labourer_id) || 0;
            const computedAmount = calculateAmount(workVolume, finalRate);
            if (computedAmount === null) {
                return next(AppError.badRequest(`Entry ${idx}: calculated amount is invalid`));
            }

            const hasExplicitAmount = entry.amount !== undefined && entry.amount !== null && entry.amount !== '';
            let finalAmount = computedAmount;
            let isAmountOverride = false;
            if (hasExplicitAmount) {
                const parsedOverride = parsePositiveAmount(entry.amount);
                if (parsedOverride === null) {
                    return next(AppError.badRequest(`Entry ${idx}: amount must be a positive number`));
                }
                finalAmount = fromPaise(toPaise(parsedOverride));
                isAmountOverride = toPaise(finalAmount) !== toPaise(computedAmount);
            }

            const flags = await detectAnomalies({ ...entry, amount: finalAmount, meters: workVolume }, req.orgId);

            const insertRow = {
                ...entry,
                supervisor_id: req.user.id,
                amount: finalAmount,
                wage_amount: finalAmount,
                rate_applied: finalRate > 0 ? finalRate : null,
                organization_id: req.orgId,
                flags,
                status: 'pending'
            };
            if (rowKey) {
                insertRow.idempotency_key = rowKey;
            }

            toInsert.push(insertRow);
            insertMeta.push({ idx, rowKey, isAmountOverride, computedAmount, overrideAmount: finalAmount });
        }

        const newlyInserted = [];
        const uniqueProjectsInBatch = new Set();

        if (toInsert.length > 0) {
            const { data, error } = await supabase
                .from('work_entries')
                .insert(toInsert)
                .select();

            if (!error && Array.isArray(data)) {
                data.forEach((row, i) => {
                    const meta = insertMeta[i];
                    resolvedByIndex[meta.idx] = row;
                    newlyInserted.push({ row, meta });
                    if (row.project_id) uniqueProjectsInBatch.add(row.project_id);
                });
            } else if (error?.code === '23505' && nonNullKeys.length > 0) {
                // Concurrent retry race: fall back to per-row insert + select-on-conflict
                for (let i = 0; i < toInsert.length; i++) {
                    const rowPayload = toInsert[i];
                    const meta = insertMeta[i];
                    const { data: oneRow, error: oneErr } = await supabase
                        .from('work_entries')
                        .insert(rowPayload)
                        .select()
                        .single();

                    if (!oneErr && oneRow) {
                        resolvedByIndex[meta.idx] = oneRow;
                        newlyInserted.push({ row: oneRow, meta });
                        if (oneRow.project_id) uniqueProjectsInBatch.add(oneRow.project_id);
                    } else if (oneErr?.code === '23505' && meta.rowKey) {
                        const existing = await findExistingWorkEntryByKey(req.orgId, meta.rowKey);
                        if (!existing) throw oneErr;
                        resolvedByIndex[meta.idx] = existing;
                    } else {
                        throw oneErr;
                    }
                }
            } else if (error) {
                throw error;
            }
        }

        if (uniqueProjectsInBatch.size > 0) {
            const statResults = await Promise.allSettled(
                Array.from(uniqueProjectsInBatch).map(pId =>
                    supabase.rpc('update_project_stats', { _project_id: pId })
                )
            );
            statResults.forEach(r => {
                if (r.status === 'fulfilled' && r.value?.error) {
                    (req.log || logger).warn({ err: r.value.error.message }, 'update_project_stats failed');
                }
            });
        }

        for (const { row, meta } of newlyInserted) {
            if (meta.isAmountOverride) {
                await logAudit({
                    req,
                    action: 'CREATE_WITH_AMOUNT_OVERRIDE',
                    entityType: 'WorkEntry',
                    entityId: row.id,
                    newValue: {
                        ...row,
                        amount_override: true,
                        computed_amount: meta.computedAmount,
                        override_amount: meta.overrideAmount
                    }
                });
            }
        }

        if (newlyInserted.length === 0) {
            res.set('X-Idempotent-Replay', 'true');
            return res.status(200).json(resolvedByIndex);
        }

        res.status(201).json(resolvedByIndex);
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController bulkCreateWorkEntries error');
        next(error);
    }
};

/**
 * undoLastEntry
 * Reverts the most recent unpaid work entry if created within the last 10 minutes.
 */
exports.undoLastEntry = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { data: lastEntry, error: fetchError } = await supabase
            .from('work_entries')
            .select('*')
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!lastEntry) {
            return next(AppError.notFound('No recent work entries found to undo.'));
        }

        if (lastEntry.status === 'paid' || lastEntry.payment_id) {
            return next(AppError.conflict('Cannot undo a work entry that has already been paid.', 'ALREADY_PAID'));
        }

        const diffMins = (Date.now() - new Date(lastEntry.created_at).getTime()) / (1000 * 60);
        if (diffMins > 10) {
            return next(AppError.badRequest('You can only undo entries within 10 minutes of creation.', 'UNDO_WINDOW_EXPIRED'));
        }

        const { error: deleteError } = await supabase
            .from('work_entries')
            .update({ is_deleted: true, deleted_at: new Date().toISOString() })
            .eq('id', lastEntry.id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false);

        if (deleteError) throw deleteError;

        if (lastEntry.project_id) {
            const { error: statErr } = await supabase.rpc('update_project_stats', { _project_id: lastEntry.project_id });
            if (statErr) (req.log || logger).warn({ err: statErr.message }, 'update_project_stats failed');
        }

        await logAudit({
            req,
            action: 'UNDO',
            entityType: 'WorkEntry',
            entityId: lastEntry.id,
            newValue: { ...lastEntry, is_deleted: true }
        });

        res.json({
            message: 'Last entry successfully undone',
            undoneEntry: lastEntry
        });
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController undo error');
        next(error);
    }
};

/**
 * exportWeeklyReport
 * Generates a formula-safe CSV report for the last 7 days (IST).
 */
exports.exportWeeklyReport = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const startDate = getISTDateString(sevenDaysAgo);

        const { data: entries, error } = await supabase
            .from('work_entries')
            .select('*, project:projects(name, health_status)')
            .eq('organization_id', req.orgId)
            .gte('date', startDate)
            .eq('is_deleted', false)
            .order('date', { ascending: false })
            .limit(5000);

        if (error) throw error;

        const rows = [
            ['Date', 'Project Name', 'Work Done', 'Workers Count', 'Amount Paid', 'Health Status', 'Generated At'].map(escapeCsvCell).join(',')
        ];

        const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });

        (entries || []).forEach(e => {
            const row = [
                e.date,
                e.project?.name || 'Unknown',
                e.meters || e.work_done || 0,
                1,
                e.amount || 0,
                e.project?.health_status || 'Good',
                timestamp
            ].map(escapeCsvCell).join(',');
            rows.push(row);
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename=ShramFlow_Weekly_Report_${startDate}.csv`);
        res.status(200).send(rows.join('\n'));

    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController export error');
        next(error);
    }
};

exports.updateWorkEntry = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { expectedUpdatedAt, error: matchErr } = extractExpectedUpdatedAt(req);
        if (matchErr) {
            return next(AppError.badRequest(matchErr, 'INVALID_IF_MATCH'));
        }

        const updates = pickFields(req.body, WORK_ENTRY_UPDATE_FIELDS);
        if (Object.keys(updates).length === 0) {
            return next(AppError.badRequest('No valid fields provided for update'));
        }

        const { data: oldData, error: fetchError } = await supabase
            .from('work_entries')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!oldData) {
            return next(AppError.notFound('Work Entry not found'));
        }

        if (oldData.status === 'paid' || oldData.payment_id) {
            return next(AppError.conflict('Cannot edit a work entry that has already been paid', 'ALREADY_PAID'));
        }

        if (expectedUpdatedAt && oldData.updated_at) {
            if (Date.parse(oldData.updated_at) !== Date.parse(expectedUpdatedAt)) {
                return next(Object.assign(AppError.conflict('Conflict: work entry was modified by another request', 'CONFLICT'), { serverRecord: oldData }));
            }
        }

        let targetProject = null;
        if (updates.project_id) {
            targetProject = await findOrgProject(updates.project_id, req.orgId);
            if (!targetProject) {
                return next(AppError.notFound('Project not found in this organization'));
            }
        }

        // Validate numeric overrides and keep amount synchronized in integer paise
        const hasVolumeChange = updates.meters !== undefined || updates.work_done !== undefined;
        const hasRateChange = updates.rate_applied !== undefined;
        const hasExplicitAmount = updates.amount !== undefined && updates.amount !== null && updates.amount !== '';

        if (updates.rate_applied !== undefined && updates.rate_applied !== null && updates.rate_applied !== '') {
            const parsedRate = parsePositiveAmount(updates.rate_applied);
            if (parsedRate === null) {
                return next(AppError.badRequest('rate_applied must be a positive number'));
            }
            updates.rate_applied = parsedRate;
        }

        const effectiveVolume = Number(
            updates.work_done ?? updates.meters ?? oldData.work_done ?? oldData.meters ?? 0
        );
        if (!Number.isFinite(effectiveVolume) || effectiveVolume < 0) {
            return next(AppError.badRequest('Work volume (meters/work_done) must be a non-negative number'));
        }

        let isAmountOverride = false;
        let computedAmount = null;
        if (hasExplicitAmount) {
            const parsedOverride = parsePositiveAmount(updates.amount);
            if (parsedOverride === null) {
                return next(AppError.badRequest('amount must be a positive number'));
            }
            const overridePaise = toPaise(parsedOverride);
            const effRate = parsePositiveAmount(
                updates.rate_applied ?? oldData.rate_applied ?? targetProject?.default_rate
            ) || 0;
            computedAmount = calculateAmount(effectiveVolume, effRate);
            updates.amount = fromPaise(overridePaise);
            updates.wage_amount = updates.amount;
            isAmountOverride = computedAmount === null || overridePaise !== toPaise(computedAmount);
        } else if (hasVolumeChange || hasRateChange || updates.project_id !== undefined) {
            let effRate = parsePositiveAmount(updates.rate_applied ?? oldData.rate_applied ?? targetProject?.default_rate);
            if (!effRate && oldData.labourer_id) {
                const lab = await findOrgLabourer(oldData.labourer_id, req.orgId);
                effRate = parsePositiveAmount(lab?.rate_per_meter);
            }
            if (effRate) {
                computedAmount = calculateAmount(effectiveVolume, effRate);
                if (computedAmount !== null) {
                    updates.rate_applied = effRate;
                    updates.amount = computedAmount;
                    updates.wage_amount = computedAmount;
                }
            }
        }

        let updateQuery = supabase
            .from('work_entries')
            .update(updates)
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .is('payment_id', null);

        if (expectedUpdatedAt && oldData.updated_at) {
            updateQuery = updateQuery.eq('updated_at', oldData.updated_at);
        }

        const { data: newData, error: updateError } = await updateQuery
            .select()
            .maybeSingle();

        if (updateError) throw updateError;
        if (!newData) {
            const { data: fresh } = await supabase
                .from('work_entries')
                .select('*')
                .eq('id', id)
                .eq('organization_id', req.orgId)
                .maybeSingle();
            return next(Object.assign(
                AppError.conflict('Conflict: work entry was modified or paid by another request', 'CONFLICT'),
                { serverRecord: fresh || oldData }
            ));
        }

        const { error: historyError } = await supabase.from('edit_history').insert({
            organization_id: req.orgId,
            entity_id: id,
            entity_type: 'WorkEntry',
            previous_data: oldData,
            updated_data: newData,
            reason: typeof req.body.editReason === 'string' && req.body.editReason.trim()
                ? req.body.editReason.trim().slice(0, 500)
                : (isAmountOverride ? 'Supervisor Amount Override' : 'Standard Update'),
            updated_by: req.user.id
        });
        if (historyError) {
            (req.log || logger).warn({ err: historyError.message }, 'WorkController edit_history insert failed');
        }

        if (isAmountOverride) {
            await logAudit({
                req,
                action: 'UPDATE_WITH_AMOUNT_OVERRIDE',
                entityType: 'WorkEntry',
                entityId: id,
                oldValue: oldData,
                newValue: {
                    ...newData,
                    amount_override: true,
                    computed_amount: computedAmount,
                    override_amount: updates.amount
                }
            });
        }

        res.json(newData);
    } catch (error) {
        next(error);
    }
};

/**
 * updateWorkStatus
 * Approve or reject a work entry with validated state transitions and optional optimistic lock.
 */
exports.updateWorkStatus = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { status, rejected_reason } = req.body;

        if (!req.orgId || req.orgId === 'null') {
            return next(AppError.forbidden('Invalid organization context', 'ORG_REQUIRED'));
        }

        const { expectedUpdatedAt, error: matchErr } = extractExpectedUpdatedAt(req);
        if (matchErr) {
            return next(AppError.badRequest(matchErr, 'INVALID_IF_MATCH'));
        }

        const allowedStatuses = ['draft', 'pending', 'submitted', 'approved', 'rejected'];
        if (!allowedStatuses.includes(status)) {
            return next(AppError.badRequest('Invalid status (paid status can only be set by payment settlement)', 'INVALID_STATUS'));
        }

        const { data: existing, error: fetchError } = await supabase
            .from('work_entries')
            .select('id, status, payment_id, approved_by, approved_at, updated_at')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!existing) {
            return next(AppError.notFound('Work Entry not found'));
        }

        if (expectedUpdatedAt && existing.updated_at) {
            if (Date.parse(existing.updated_at) !== Date.parse(expectedUpdatedAt)) {
                return next(Object.assign(
                    AppError.conflict('Conflict: work entry was modified by another request', 'CONFLICT'),
                    { serverRecord: existing }
                ));
            }
        }

        const allowedNext = ALLOWED_STATUS_TRANSITIONS[existing.status] || new Set();
        if (existing.status !== status && !allowedNext.has(status)) {
            return next(AppError.conflict(`Cannot transition work entry from '${existing.status}' to '${status}'`, 'INVALID_TRANSITION'));
        }

        const updates = {
            status,
            approved_by: status === 'approved' ? req.user.id : (status === 'rejected' ? null : existing.approved_by),
            approved_at: status === 'approved' ? new Date().toISOString() : (status === 'rejected' ? null : existing.approved_at),
            rejected_reason: status === 'rejected' ? (rejected_reason || null) : null
        };

        let statusQuery = supabase
            .from('work_entries')
            .update(updates)
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false);

        if (expectedUpdatedAt && existing.updated_at) {
            statusQuery = statusQuery.eq('updated_at', existing.updated_at);
        }

        const { data, error } = await statusQuery
            .select()
            .maybeSingle();

        if (error) {
            (req.log || logger).error({ err: error.message }, 'WorkController updateWorkStatus DB error');
            return next(error.code === 'PGRST116' ? AppError.notFound('Work Entry not found') : AppError.badRequest(error.message, 'UPDATE_FAILED'));
        }
        if (!data) {
            const { data: fresh } = await supabase
                .from('work_entries')
                .select('*')
                .eq('id', id)
                .eq('organization_id', req.orgId)
                .maybeSingle();
            return next(Object.assign(
                AppError.conflict('Conflict: work entry was modified by another request', 'CONFLICT'),
                { serverRecord: fresh || existing }
            ));
        }

        try {
            await logAudit({
                req,
                action: status === 'approved' ? 'APPROVE' : (status === 'rejected' ? 'REJECT' : 'STATUS_UPDATE'),
                entityType: 'WorkEntry',
                entityId: id,
                oldValue: existing,
                newValue: data
            });
        } catch (auditErr) {
            (req.log || logger).warn({ err: auditErr.message }, 'WorkController audit logging failed');
        }

        if (status === 'approved' || status === 'rejected') {
            try {
                const { data: labourer } = await supabase
                    .from('labourers')
                    .select('user_id')
                    .eq('id', data.labourer_id)
                    .eq('organization_id', req.orgId)
                    .maybeSingle();

                if (labourer?.user_id) {
                    const { error: notifyError } = await supabase.rpc('create_notification', {
                        _org_id: req.orgId,
                        _user_id: labourer.user_id,
                        _title: status === 'approved' ? 'Work Approved' : 'Work Rejected',
                        _message: status === 'approved'
                            ? `Your work on ${data.date} for ${data.meters || data.work_done || 0}m has been approved.`
                            : `Your work on ${data.date} was rejected: ${rejected_reason || 'No reason provided'}`,
                        _type: status === 'approved' ? 'success' : 'error',
                        _action_url: `/labour/${data.labourer_id}/ledger`
                    });

                    if (notifyError) {
                        (req.log || logger).warn({ err: notifyError.message }, 'WorkController notification RPC failed');
                    }
                }
            } catch (notifyErr) {
                (req.log || logger).warn({ err: notifyErr.message }, 'WorkController notification failed');
            }
        }

        res.json(data);
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController updateWorkStatus error');
        next(error);
    }
};

/**
 * deleteWorkEntry (Soft Delete)
 */
exports.deleteWorkEntry = async (req, res, next) => {
    try {
        const { id } = req.params;

        const workEntry = await baseService.moveToTrash({
            table: 'work_entries',
            id,
            orgId: req.orgId,
            userId: req.user.id
        });

        await logAudit({
            req,
            action: 'DELETE',
            entityType: 'WorkEntry',
            entityId: id,
            newValue: { ...workEntry, is_deleted: true }
        });

        res.json({ message: 'Work Entry moved to Recycle Bin' });
    } catch (error) {
        next(error);
    }
};

/**
 * getPendingAcknowledgments
 * Fetch pending acknowledgments scoped to organization and (for labour users) own record only.
 */
exports.getPendingAcknowledgments = async (req, res, next) => {
    try {
        const { labourerId } = req.query;
        if (!labourerId) {
            return next(AppError.badRequest('labourerId is required'));
        }

        const { data: targetLabourer, error: labErr } = await supabase
            .from('labourers')
            .select('id, user_id')
            .eq('id', labourerId)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (labErr) throw labErr;
        if (!targetLabourer) {
            return next(AppError.notFound('Labourer not found in this organization'));
        }

        if (!isPrivilegedUser(req) && targetLabourer.user_id !== req.user.id) {
            return next(AppError.forbidden('Unauthorized to view these acknowledgments'));
        }

        const { data, error } = await supabase
            .from('work_acknowledgments')
            .select('*, work_entries!inner(*)')
            .eq('labourer_id', labourerId)
            .eq('work_entries.organization_id', req.orgId)
            .eq('status', 'pending');

        if (error) throw error;
        res.json(data);
    } catch (error) {
        next(error);
    }
};

/**
 * acknowledgeWork
 * Labourer confirms or disputes their own work entry within their organization.
 */
exports.acknowledgeWork = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { status, notes } = req.body;

        if (!['confirmed', 'disputed'].includes(status)) {
            return next(AppError.badRequest('Invalid acknowledgment status'));
        }

        const { data: ack, error: fetchError } = await supabase
            .from('work_acknowledgments')
            .select('id, labourer_id, status, work_entries!inner(organization_id)')
            .eq('id', id)
            .eq('work_entries.organization_id', req.orgId)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!ack) {
            return next(AppError.notFound('Acknowledgment not found'));
        }

        if (!isPrivilegedUser(req)) {
            const { data: labourer } = await supabase
                .from('labourers')
                .select('id')
                .eq('id', ack.labourer_id)
                .eq('user_id', req.user.id)
                .eq('organization_id', req.orgId)
                .maybeSingle();

            if (!labourer) {
                return next(AppError.forbidden('Unauthorized to update this acknowledgment'));
            }
        }

        const { data, error } = await supabase
            .from('work_acknowledgments')
            .update({
                status,
                notes: typeof notes === 'string' ? notes.slice(0, 1000) : null,
                responded_at: new Date().toISOString()
            })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        await logAudit({
            req,
            action: 'ACKNOWLEDGE',
            entityType: 'WorkAcknowledgment',
            entityId: id,
            newValue: data
        });

        res.json(data);
    } catch (error) {
        next(error);
    }
};

/**
 * getSmartSplit
 * Provides EquiFlow recommendations for work distribution.
 */
exports.getSmartSplit = async (req, res, next) => {
    try {
        const { labour_ids, total_quantity } = req.body;
        const parsedQty = parsePositiveAmount(total_quantity);

        if (!Array.isArray(labour_ids) || labour_ids.length === 0 || !parsedQty) {
            return next(AppError.badRequest('labour_ids array and positive total_quantity are required'));
        }

        const uniqueLabourIds = [...new Set(labour_ids.filter(Boolean))];
        const { data: validLabourers, error: labErr } = await supabase
            .from('labourers')
            .select('id')
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .in('id', uniqueLabourIds);

        if (labErr) throw labErr;
        if ((validLabourers || []).length !== uniqueLabourIds.length) {
            return next(AppError.notFound('One or more labourers were not found in this organization'));
        }

        const recommendations = await equiflowService.calculateSmartDistribution(
            uniqueLabourIds,
            parsedQty,
            req.orgId
        );

        res.json(recommendations);
    } catch (error) {
        (req.log || logger).error({ err: error.message }, 'WorkController smartSplit error');
        next(error);
    }
};
