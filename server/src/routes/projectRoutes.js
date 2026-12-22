const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { protect, authorize } = require('../middlewares/authMiddleware');
const intelligenceService = require('../services/intelligenceService');
const { getISTDateString, parsePositiveAmount } = require('../utils/helpers');

// Get projects with 'Pulse' metrics (budget used, today's workforce)
router.get('/pulse', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Organization context required for Pulse metrics' });
        }

        const { data, error } = await supabase
            .from('projects')
            .select(`
                *,
                work_entries(amount, date, labourer_id, is_deleted)
            `)
            .eq('organization_id', req.orgId);

        if (error) {
            console.error('[ProjectPulse] DB Error:', error.message);
            throw error;
        }

        if (!data) return res.json([]);

        const today = getISTDateString();
        const pulsedData = data.filter(p => p.is_deleted !== true).map(project => {
            const entries = (project.work_entries || []).filter(e => e.is_deleted !== true);

            const budgetUsed = entries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
            const activeToday = new Set(
                entries.filter(e => e.date === today).map(e => e.labourer_id)
            ).size;

            const { work_entries, ...rest } = project;
            return {
                ...rest,
                budget_used: budgetUsed,
                active_today: activeToday
            };
        });

        res.json(pulsedData);
    } catch (error) {
        next(error);
    }
});

// Get all active projects for org
router.get('/', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Organization context required' });
        }

        const { data, error } = await supabase
            .from('projects')
            .select('*')
            .eq('organization_id', req.orgId)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('[Projects] DB Error:', error.message);
            throw error;
        }

        res.json((data || []).filter(p => p.is_deleted !== true));
    } catch (error) {
        next(error);
    }
});

// Create new project
router.post('/', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        if (!req.orgId) {
            return res.status(403).json({ error: 'Organization context required' });
        }

        const { name, description, budget, site_location, start_date, end_date, work_type, total_work_target } = req.body;
        if (!name || typeof name !== 'string' || !name.trim()) {
            return res.status(400).json({ error: 'Project name is required' });
        }
        if (budget !== undefined && budget !== null && budget !== '' && parsePositiveAmount(budget) === null && Number(budget) !== 0) {
            return res.status(400).json({ error: 'Budget must be a non-negative number' });
        }

        const { data, error } = await supabase
            .from('projects')
            .insert({
                name: name.trim(),
                description,
                budget,
                site_location,
                start_date,
                end_date,
                work_type,
                total_work_target,
                organization_id: req.orgId
            })
            .select()
            .single();

        if (error) throw error;
        res.status(201).json(data);
    } catch (error) {
        next(error);
    }
});

// Get project by ID
router.get('/:id', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('projects')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .or('is_deleted.eq.false,is_deleted.is.null')
            .maybeSingle();

        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Project not found' });

        res.json(data);
    } catch (error) {
        next(error);
    }
});

// Get AI Project Intelligence (Predictive analytics) scoped to org
router.get('/:id/intelligence', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        const { id } = req.params;
        const insight = await intelligenceService.getProjectHealth(id, req.orgId);
        res.json(insight);
    } catch (error) {
        if (error.message === 'Project not found') {
            return res.status(404).json({ error: 'Project not found' });
        }
        next(error);
    }
});

// Soft delete project (Move to trash using canonical `data` JSONB schema)
router.delete('/:id', protect, authorize(['supervisor', 'admin']), async (req, res, next) => {
    try {
        const { id } = req.params;
        const orgId = req.orgId;

        const { data: project, error: fetchError } = await supabase
            .from('projects')
            .select('*')
            .eq('id', id)
            .eq('organization_id', orgId)
            .or('is_deleted.eq.false,is_deleted.is.null')
            .maybeSingle();

        if (fetchError) throw fetchError;
        if (!project) {
            return res.status(404).json({ error: 'Project not found' });
        }

        const deletedAt = new Date().toISOString();
        const { error: updateError } = await supabase
            .from('projects')
            .update({ is_deleted: true, deleted_at: deletedAt })
            .eq('id', id)
            .eq('organization_id', orgId);

        if (updateError) throw updateError;

        const { error: trashError } = await supabase
            .from('trash')
            .insert({
                organization_id: orgId,
                entity_type: 'Project',
                entity_id: id,
                data: project,
                deleted_by: req.user.id,
                deleted_at: deletedAt
            });

        if (trashError) {
            console.error('[ProjectDelete] Trash log error:', trashError.message);
            await supabase
                .from('projects')
                .update({ is_deleted: false, deleted_at: null })
                .eq('id', id)
                .eq('organization_id', orgId);
            throw trashError;
        }

        res.json({ message: 'Project moved to trash' });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
