const supabase = require('../config/supabase');
const { logAudit } = require('../utils/logger');
const baseService = require('../services/baseService');
const equiflowService = require('../services/equiflowService');
const {
    getISTDateString,
    escapeCsvCell,
    clampPagination,
    parsePositiveAmount,
    pickFields
} = require('../utils/helpers');

const MAX_BULK_ENTRIES = 200;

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
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { page, limit, from, to } = clampPagination(req.query.page, req.query.limit, 10, 200);
        const { status } = req.query;
        let { labourer_id } = req.query;
        const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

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
                return res.status(403).json({ error: 'Not authorized to view another labourer’s work entries' });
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
        console.warn('[AnomalyDetection] Engine failed:', e.message);
    }

    return flags;
};

exports.createWorkEntry = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const payload = pickFields(req.body, WORK_ENTRY_CREATE_FIELDS);
        const isSelfSubmit = !isPrivilegedUser(req);

        // Non-privileged (labour) users may only submit claims for their own record as 'submitted'
        if (isSelfSubmit) {
            const { data: ownLabourer, error: labErr } = await supabase
                .from('labourers')
                .select('id, rate_per_meter')
                .eq('user_id', req.user.id)
                .eq('organization_id', req.orgId)
                .eq('is_deleted', false)
                .maybeSingle();

            if (labErr) throw labErr;
            if (!ownLabourer) {
                return res.status(403).json({ error: 'No labourer profile linked to this account' });
            }
            payload.labourer_id = ownLabourer.id;
            delete payload.amount;
            delete payload.rate_applied;
            if (ownLabourer.rate_per_meter > 0) {
                payload.rate_applied = Number(ownLabourer.rate_per_meter);
            }
        }

        const { labourer_id, project_id, date, meters, work_done, rate_applied, amount } = payload;

        if (!labourer_id || !date || (!meters && !work_done)) {
            return res.status(400).json({
                error: 'Missing required fields',
                required: ['labourer_id', 'date', 'work_done']
            });
        }

        const workVolume = Number(work_done ?? meters);
        if (!Number.isFinite(workVolume) || workVolume <= 0) {
            return res.status(400).json({ error: 'Work volume (meters/work_done) must be a positive number' });
        }

        let finalAmount = amount !== undefined && amount !== null && amount !== '' ? parsePositiveAmount(amount) : null;
        if (amount !== undefined && amount !== null && amount !== '' && finalAmount === null) {
            return res.status(400).json({ error: 'amount must be a positive number' });
        }

        let finalRate = rate_applied !== undefined && rate_applied !== null && rate_applied !== '' ? parsePositiveAmount(rate_applied) : null;
        if (finalAmount === null && project_id) {
            const { data: project } = await supabase
                .from('projects')
                .select('default_rate, rate_type')
                .eq('id', project_id)
                .eq('organization_id', req.orgId)
                .maybeSingle();

            finalRate = finalRate || project?.default_rate || 1;
            finalAmount = workVolume * finalRate;
        } else if (finalAmount === null && finalRate) {
            finalAmount = workVolume * finalRate;
        }

        const flags = await detectAnomalies({ ...payload, amount: finalAmount, meters: workVolume }, req.orgId);

        const { data, error } = await supabase
            .from('work_entries')
            .insert({
                ...payload,
                amount: finalAmount,
                rate_applied: finalRate,
                status: isSelfSubmit ? 'submitted' : 'pending',
                organization_id: req.orgId,
                flags
            })
            .select()
            .single();

        if (error) throw error;

        if (project_id) {
            const { error: statErr } = await supabase.rpc('update_project_stats', { _project_id: project_id });
            if (statErr) {
                console.warn('[WorkController] update_project_stats failed:', statErr.message);
            }
        }

        await logAudit({
            req,
            action: 'CREATE',
            entityType: 'WorkEntry',
            entityId: data.id,
            newValue: data
        });

        res.status(201).json(data);
    } catch (error) {
        console.error('[WorkController] createWorkEntry Error:', error.message);
        next(error);
    }
};

/**
 * bulkCreateWorkEntries
 * Enforces batch size limits, allowlisted fields, and org-scoped rate lookups.
 */
exports.bulkCreateWorkEntries = async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const { entries } = req.body;
        if (!Array.isArray(entries) || entries.length === 0) {
            return res.status(400).json({ error: 'Invalid or empty entries array' });
        }
        if (entries.length > MAX_BULK_ENTRIES) {
            return res.status(400).json({ error: `Bulk upload exceeds limit of ${MAX_BULK_ENTRIES} entries` });
        }

        const projectIds = [...new Set(entries.map(e => e?.project_id).filter(Boolean))];
        const projectRates = {};

        if (projectIds.length > 0) {
            const { data: projects, error: pError } = await supabase
                .from('projects')
                .select('id, default_rate')
                .eq('organization_id', req.orgId)
                .in('id', projectIds);

            if (!pError && projects) {
                projects.forEach(p => {
                    projectRates[p.id] = p.default_rate || 1;
                });
            }
        }

        const processedEntries = [];
        const uniqueProjectsInBatch = new Set();

        for (const rawEntry of entries) {
            const entry = pickFields(rawEntry, WORK_ENTRY_CREATE_FIELDS);
            if (!entry.labourer_id || !entry.date) {
                return res.status(400).json({ error: 'Every entry requires labourer_id and date' });
            }

            const workVolume = Number(entry.work_done ?? entry.meters ?? 0);
            if (!Number.isFinite(workVolume) || workVolume < 0) {
                return res.status(400).json({ error: 'Invalid work volume in bulk entry' });
            }

            const finalRate = parsePositiveAmount(entry.rate_applied) || projectRates[entry.project_id] || 1;
            const finalAmount = entry.amount !== undefined && entry.amount !== null && entry.amount !== ''
                ? parsePositiveAmount(entry.amount)
                : (workVolume * finalRate);

            if (finalAmount === null) {
                return res.status(400).json({ error: 'Invalid amount in bulk entry' });
            }

            const flags = await detectAnomalies({ ...entry, amount: finalAmount, meters: workVolume }, req.orgId);

            processedEntries.push({
                ...entry,
                amount: finalAmount,
                rate_applied: finalRate,
                organization_id: req.orgId,
                flags,
                status: 'pending'
            });

            if (entry.project_id) uniqueProjectsInBatch.add(entry.project_id);
        }

        const { data, error } = await supabase
            .from('work_entries')
            .insert(processedEntries)
            .select();

        if (error) throw error;

        const statResults = await Promise.allSettled(
            Array.from(uniqueProjectsInBatch).map(pId =>
                supabase.rpc('update_project_stats', { _project_id: pId })
            )
        );
        statResults.forEach(r => {
            if (r.status === 'fulfilled' && r.value?.error) {
                console.warn('[WorkController] update_project_stats failed:', r.value.error.message);
            }
        });

        res.status(201).json(data);
    } catch (error) {
        console.error('[WorkController] bulkCreateWorkEntries Error:', error.message);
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
            return res.status(403).json({ error: 'Invalid organization context' });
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
            return res.status(404).json({ error: 'No recent work entries found to undo.' });
        }

        if (lastEntry.status === 'paid' || lastEntry.payment_id) {
            return res.status(409).json({ error: 'Cannot undo a work entry that has already been paid.' });
        }

        const diffMins = (Date.now() - new Date(lastEntry.created_at).getTime()) / (1000 * 60);
        if (diffMins > 10) {
            return res.status(400).json({
                error: 'Undo window expired',
                message: 'You can only undo entries within 10 minutes of creation.'
            });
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
            if (statErr) console.warn('[WorkController] update_project_stats failed:', statErr.message);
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
        console.error('[WorkController] Undo Error:', error.message);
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
            return res.status(403).json({ error: 'Invalid organization context' });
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
        console.error('[WorkController] Export Error:', error.message);
        next(error);
    }
};

exports.updateWorkEntry = async (req, res, next) => {
    try {
        const { id } = req.params;
        const updates = pickFields(req.body, WORK_ENTRY_UPDATE_FIELDS);
        if (Object.keys(updates).length === 0) {
            return res.status(400).json({ error: 'No valid fields provided for update' });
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
            return res.status(404).json({ error: 'Work Entry not found' });
        }

        if (oldData.status === 'paid' || oldData.payment_id) {
            return res.status(409).json({ error: 'Cannot edit a work entry that has already been paid' });
        }

        const { data: newData, error: updateError } = await supabase
            .from('work_entries')
            .update(updates)
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .select()
            .single();

        if (updateError) throw updateError;

        const { error: historyError } = await supabase.from('edit_history').insert({
            organization_id: req.orgId,
            entity_id: id,
            entity_type: 'WorkEntry',
            previous_data: oldData,
            updated_data: newData,
            reason: typeof req.body.editReason === 'string' && req.body.editReason.trim()
                ? req.body.editReason.trim().slice(0, 500)
                : 'Standard Update',
            updated_by: req.user.id
        });
        if (historyError) {
            console.warn('[WorkController] edit_history insert failed:', historyError.message);
        }

        res.json(newData);
    } catch (error) {
        next(error);
    }
};

/**
 * updateWorkStatus
 * Approve or reject a work entry with validated state transitions.
 */
exports.updateWorkStatus = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { status, rejected_reason } = req.body;

        if (!req.orgId || req.orgId === 'null') {
            return res.status(403).json({ error: 'Invalid organization context' });
        }

        const allowedStatuses = ['draft', 'pending', 'submitted', 'approved', 'rejected'];
        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({ error: 'Invalid status (paid status can only be set by payment settlement)' });
        }

        const { data: existing, error: fetchError } = await supabase
            .from('work_entries')
            .select('id, status, payment_id, approved_by, approved_at')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .eq('is_deleted', false)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!existing) {
            return res.status(404).json({ error: 'Work Entry not found' });
        }

        const allowedNext = ALLOWED_STATUS_TRANSITIONS[existing.status] || new Set();
        if (existing.status !== status && !allowedNext.has(status)) {
            return res.status(409).json({
                error: `Cannot transition work entry from '${existing.status}' to '${status}'`
            });
        }

        const updates = {
            status,
            approved_by: status === 'approved' ? req.user.id : (status === 'rejected' ? null : existing.approved_by),
            approved_at: status === 'approved' ? new Date().toISOString() : (status === 'rejected' ? null : existing.approved_at),
            rejected_reason: status === 'rejected' ? (rejected_reason || null) : null
        };

        const { data, error } = await supabase
            .from('work_entries')
            .update(updates)
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .select()
            .single();

        if (error) {
            console.error('[WorkController.updateWorkStatus] DB Update Error:', error.message);
            return res.status(error.code === 'PGRST116' ? 404 : 400).json({
                error: 'Update failed',
                message: error.message
            });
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
            console.warn('[WorkController] Audit logging failed:', auditErr.message);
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
                        console.warn('[WorkController] Notification RPC failed:', notifyError.message);
                    }
                }
            } catch (notifyErr) {
                console.warn('[WorkController] Notification failed:', notifyErr.message);
            }
        }

        res.json(data);
    } catch (error) {
        console.error('[WorkController.updateWorkStatus] Error:', error.message);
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
            return res.status(400).json({ error: 'labourerId is required' });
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
            return res.status(404).json({ error: 'Labourer not found in this organization' });
        }

        if (!isPrivilegedUser(req) && targetLabourer.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Unauthorized to view these acknowledgments' });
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
            return res.status(400).json({ error: 'Invalid acknowledgment status' });
        }

        const { data: ack, error: fetchError } = await supabase
            .from('work_acknowledgments')
            .select('id, labourer_id, status, work_entries!inner(organization_id)')
            .eq('id', id)
            .eq('work_entries.organization_id', req.orgId)
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!ack) {
            return res.status(404).json({ error: 'Acknowledgment not found' });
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
                return res.status(403).json({ error: 'Unauthorized to update this acknowledgment' });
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
            return res.status(400).json({ error: 'labour_ids array and positive total_quantity are required' });
        }

        const recommendations = await equiflowService.calculateSmartDistribution(
            labour_ids,
            parsedQty,
            req.orgId
        );

        res.json(recommendations);
    } catch (error) {
        console.error('[WorkController] SmartSplit Error:', error.message);
        next(error);
    }
};
