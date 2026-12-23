const supabase = require('../config/supabase');
const AppError = require('../core/AppError');

const TABLE_MAP = {
    Labourer: 'labourers',
    WorkEntry: 'work_entries',
    Payment: 'payments',
    Project: 'projects',
    WorkDispute: 'work_acknowledgments'
};

exports.getTrashItems = async (req, res, next) => {
    try {
        const { data, error } = await supabase
            .from('trash')
            .select('*')
            .eq('organization_id', req.orgId)
            .order('deleted_at', { ascending: false });

        if (error) throw error;
        res.json(data);
    } catch (error) {
        next(error);
    }
};

exports.restoreItem = async (req, res, next) => {
    try {
        const { id } = req.params;

        const { data: trashRecord, error: fetchError } = await supabase
            .from('trash')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .single();

        if (fetchError || !trashRecord) {
            return next(AppError.notFound('Trash record not found'));
        }

        const { entity_type, entity_id } = trashRecord;
        const tableName = TABLE_MAP[entity_type];
        if (!tableName) {
            return next(AppError.badRequest('Unknown entity type', 'UNKNOWN_ENTITY_TYPE'));
        }

        const { error: restoreError } = await supabase
            .from(tableName)
            .update({ is_deleted: false, deleted_at: null })
            .eq('id', entity_id)
            .eq('organization_id', req.orgId);

        if (restoreError) throw restoreError;

        const { error: deleteError } = await supabase
            .from('trash')
            .delete()
            .eq('id', id)
            .eq('organization_id', req.orgId);

        if (deleteError) throw deleteError;

        res.json({ message: `${entity_type} restored successfully` });
    } catch (error) {
        next(error);
    }
};

exports.permanentDelete = async (req, res, next) => {
    try {
        const { id } = req.params;

        const { data: trashRecord, error: fetchError } = await supabase
            .from('trash')
            .select('*')
            .eq('id', id)
            .eq('organization_id', req.orgId)
            .single();

        if (fetchError || !trashRecord) {
            return next(AppError.notFound('Trash record not found'));
        }

        const { entity_type, entity_id } = trashRecord;
        const tableName = TABLE_MAP[entity_type];

        if (tableName) {
            const { error: permDeleteError } = await supabase
                .from(tableName)
                .delete()
                .eq('id', entity_id)
                .eq('organization_id', req.orgId);

            if (permDeleteError) throw permDeleteError;
        }

        const { error: deleteError } = await supabase
            .from('trash')
            .delete()
            .eq('id', id)
            .eq('organization_id', req.orgId);

        if (deleteError) throw deleteError;

        res.json({ message: `${entity_type} deleted permanently` });
    } catch (error) {
        next(error);
    }
};
