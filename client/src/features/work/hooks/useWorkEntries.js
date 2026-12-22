import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/features/auth/hooks/useAuth';
import { useToast } from '@/features/shared/hooks/use-toast';
import { workService } from '@/features/work/services/workService';

export const useWorkEntries = (labourerId, { page = 1, limit = 10, status, search = '' } = {}) => {
    const { user } = useAuth();
    const { toast } = useToast();
    const queryClient = useQueryClient();

    const { data, isLoading, error } = useQuery({
        queryKey: ['work_entries', user?.id, labourerId, user?.organization_id, page, limit, status, search],
        queryFn: async () => {
            if (!user) return { data: [], pagination: {} };
            if (labourerId === 'undefined') return { data: [], pagination: {} };

            return await workService.getWorkEntries(labourerId, user?.organization_id, page, limit, status, search);
        },
        enabled: !!user
    });

    const workEntries = data?.data || [];
    const pagination = data?.pagination || { total: 0, page: 1, limit: 10, totalPages: 1 };

    const createWorkEntry = useMutation({
        mutationFn: async (formData) => {
            return await workService.createWorkEntry({
                labourer_id: formData.labourer_id,
                project_id: formData.project_id || null,
                date: formData.date,
                task_type: formData.task_type,
                meters: formData.meters || null,
                hours: formData.hours || null,
                amount: formData.amount,
                location: formData.location || null,
                description: formData.description || null,
                status: 'pending'
            });
        },

        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['work_entries'] });
            queryClient.invalidateQueries({ queryKey: ['activities'] });
            queryClient.invalidateQueries({ queryKey: ['dashboard_stats'] });
            queryClient.invalidateQueries({ queryKey: ['labourers'] });
            queryClient.invalidateQueries({ queryKey: ['daily_logs'] });
            toast({
                title: 'Work Entry Saved',
                description: 'Record added successfully.'
            });
        },
        onError: (error) => {
            toast({
                title: 'Error',
                description: error.message,
                variant: 'destructive'
            });
        }
    });

    const approveWorkEntry = useMutation({
        mutationFn: async (id) => {
            return await workService.updateWorkStatus(id, 'approved');
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['work_entries'] });
            queryClient.invalidateQueries({ queryKey: ['dashboard_stats'] });
            toast({
                title: 'Entry Approved',
                description: 'Work entry has been approved.'
            });
        },
        onError: (error) => {
            toast({
                title: 'Approval Failed',
                description: error.message || 'Could not approve work entry.',
                variant: 'destructive'
            });
        }
    });

    const approveBulkWorkEntries = useMutation({
        mutationFn: async (ids) => {
            // Sequential updates for simplicity if backend doesn't support bulk PATCH yet
            // Or update backend to support it. For now, Promise.all.
            return await Promise.all(ids.map(id => workService.updateWorkStatus(id, 'approved')));
        },
        onSuccess: (data) => {
            queryClient.invalidateQueries({ queryKey: ['work_entries'] });
            queryClient.invalidateQueries({ queryKey: ['dashboard_stats'] });
            toast({
                title: 'Bulk Approved',
                description: `${data.length} work entries have been approved.`
            });
        },
        onError: (error) => {
            toast({
                title: 'Bulk Approval Failed',
                description: error.message || 'Could not approve selected entries.',
                variant: 'destructive'
            });
        }
    });

    const flagWorkEntry = useMutation({
        mutationFn: async ({ id, reason }) => {
            return await workService.updateWorkStatus(id, 'rejected', reason);
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['work_entries'] });
            queryClient.invalidateQueries({ queryKey: ['activities'] });
            queryClient.invalidateQueries({ queryKey: ['dashboard_stats'] });
            toast({
                title: 'Entry Flagged',
                description: 'Work entry has been flagged for review.',
                variant: 'destructive'
            });
        },
        onError: (error) => {
            toast({
                title: 'Flagging Failed',
                description: error.message || 'Could not flag work entry.',
                variant: 'destructive'
            });
        }
    });

    const deleteWorkEntry = useMutation({
        mutationFn: async (id) => {
            return await workService.deleteWorkEntry(id);
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['work_entries'] });
            queryClient.invalidateQueries({ queryKey: ['activities'] });
            queryClient.invalidateQueries({ queryKey: ['dashboard_stats'] });
            queryClient.invalidateQueries({ queryKey: ['labourers'] });
            toast({
                title: 'Work Entry Removed',
                description: 'Record moved to Recycle Bin.',
                variant: 'destructive'
            });
        },
        onError: (error) => {
            toast({
                title: 'Error',
                description: error.message,
                variant: 'destructive'
            });
        }
    });

    return {
        workEntries,
        pagination,
        isLoading,
        error,
        createWorkEntry,
        approveWorkEntry,
        approveBulkWorkEntries,
        flagWorkEntry,
        deleteWorkEntry
    };
};
