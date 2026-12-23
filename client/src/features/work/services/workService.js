import { supabase } from '@/api/supabase';
import { WorkEntry } from '@/features/work/models/WorkEntry';
import { API_BASE } from '@/api/api';

function createRequestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `req-${crypto.randomUUID()}`;
    }
    return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildHttpError(response, errorBody, fallbackMessage) {
    const err = new Error(errorBody?.error || errorBody?.message || fallbackMessage);
    err.status = response.status;
    if (errorBody?.code) err.code = errorBody.code;
    if (errorBody?.serverRecord) err.serverRecord = errorBody.serverRecord;
    return err;
}

/**
 * WorkService
 * Handles work entries, disputes, and related data.
 */
export const workService = {
    /**
     * Fetch work entries for a specific labourer
     * @param {string} labourerId
     * @returns {Promise<{ data: WorkEntry[], pagination: Object }>}
     */
    async getWorkEntries(labourerId, organizationId, page = 1, limit = 10, status, search = '') {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            if (import.meta.env.DEV) console.warn("No auth token available");
            return { data: [], pagination: { total: 0, page, limit, totalPages: 0 } };
        }

        let url = `${API_BASE}/api/work`;
        const params = new URLSearchParams({ page, limit });
        if (labourerId && labourerId !== 'undefined') params.append('labourer_id', labourerId);
        if (organizationId) params.append('organization_id', organizationId);
        if (status) params.append('status', status);
        if (search) params.append('search', search);
        
        url += `?${params.toString()}`;

        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            if (import.meta.env.DEV) console.error('[WorkService] Fetch failed:', errorData);
            throw new Error(errorData.error || errorData.message || 'Failed to fetch work entries');
        }
        
        const result = await response.json();
        const entries = Array.isArray(result) ? result : (result.data || []);
        const pagination = result.pagination || { total: entries.length, page, limit, totalPages: 1 };

        const mappedEntries = entries.map(entry => new WorkEntry(entry));

        return { data: mappedEntries, pagination };
    },

    /**
     * Create a new work entry
     * @param {Object} entryData
     * @param {Object} [options]
     * @param {boolean} [options.skipOfflineEnqueue] - True when invoked from offlineSyncService to avoid duplicate re-enqueueing
     * @param {string} [options.idempotencyKey] - Stable key sent as Idempotency-Key header
     * @returns {Promise<WorkEntry>}
     */
    async createWorkEntry(entryData, options = {}) {
        const { skipOfflineEnqueue = false, idempotencyKey } = options;

        if (!skipOfflineEnqueue && !navigator.onLine) {
            const { offlineSyncService } = await import('./offlineSyncService');
            const offlineId = await offlineSyncService.enqueueWorkEntry(entryData);
            return new WorkEntry({ ...entryData, id: offlineId, status: 'pending' });
        }

        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            const authErr = new Error("Authentication token required to create work entry");
            authErr.status = 401;
            throw authErr;
        }

        const requestKey = idempotencyKey || createRequestId();

        const response = await fetch(`${API_BASE}/api/work`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                'Idempotency-Key': requestKey
            },
            body: JSON.stringify(entryData)
        });

        if (!response.ok) {
            const errorBody = await response.json().catch(() => ({}));
            throw buildHttpError(response, errorBody, 'Failed to create work entry');
        }
        const data = await response.json();
        return new WorkEntry(data);
    },

    /**
     * Create multiple work entries (Bulk Insert)
     * @param {Object[]} entriesData
     * @param {Object} [options]
     * @param {boolean} [options.skipOfflineEnqueue]
     * @param {string} [options.idempotencyKey]
     * @returns {Promise<WorkEntry[]>}
     */
    async createBulkWorkEntries(entriesData, options = {}) {
        const { skipOfflineEnqueue = false, idempotencyKey } = options;

        if (!skipOfflineEnqueue && !navigator.onLine) {
            const { offlineSyncService } = await import('./offlineSyncService');
            const batchId = await offlineSyncService.enqueueBulkWorkEntries(entriesData);
            return entriesData.map((e, idx) => new WorkEntry({ ...e, id: `${batchId}-${idx}`, status: 'pending' }));
        }

        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            const authErr = new Error("Authentication token required for bulk insert");
            authErr.status = 401;
            throw authErr;
        }

        const requestKey = idempotencyKey || createRequestId();

        const response = await fetch(`${API_BASE}/api/work/bulk`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
                'Idempotency-Key': requestKey
            },
            body: JSON.stringify({ entries: entriesData })
        });

        if (!response.ok) {
            const errorBody = await response.json().catch(() => ({}));
            if (import.meta.env.DEV) console.error('[WorkService] Bulk insert failed:', errorBody);
            throw buildHttpError(response, errorBody, 'Failed to save bulk entries');
        }

        const data = await response.json();
        return data.map(entry => new WorkEntry(entry));
    },

    /**
     * Update an existing work entry with optional optimistic concurrency check.
     * @param {string} id
     * @param {Object} updates
     * @param {Object} [options]
     * @param {string} [options.expectedUpdatedAt]
     */
    async updateWorkEntry(id, updates, options = {}) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            const authErr = new Error("Authentication token required to update work entry");
            authErr.status = 401;
            throw authErr;
        }

        const headers = {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
        };
        if (options.expectedUpdatedAt) {
            headers['If-Match'] = options.expectedUpdatedAt;
        }

        const response = await fetch(`${API_BASE}/api/work/${id}`, {
            method: 'PUT',
            headers,
            body: JSON.stringify(updates)
        });

        if (!response.ok) {
            const errorBody = await response.json().catch(() => ({}));
            throw buildHttpError(response, errorBody, 'Failed to update work entry');
        }

        return await response.json();
    },

    /**
     * Undo the most recent work entry (within 10 min window)
     */
    async undoLastEntry() {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;
        if (!token) {
            throw new Error("Authentication token required to undo work entry");
        }

        const response = await fetch(`${API_BASE}/api/work/undo`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            }
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Undo failed');
        }

        return await response.json();
    },

    /**
     * Sync any pending offline entries via the unified IndexedDB queue
     */
    async syncOfflineEntries() {
        if (!navigator.onLine) return false;
        const { offlineSyncService } = await import('./offlineSyncService');
        const result = await offlineSyncService.syncQueue();
        return result.remaining === 0 && result.failed === 0;
    },

    /**
     * Fetch pending acknowledgments (Proxied via Backend)
     * @param {string} labourerId
     * @returns {Promise<any[]>}
     */
    async getPendingAcknowledgments(labourerId) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        const response = await fetch(`${API_BASE}/api/work/acknowledgments?labourerId=${labourerId}`, {
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to fetch acknowledgments');
        }

        return await response.json();
    },

    /**
     * Acknowledge (Confirm/Dispute) a work entry (Proxied via Backend)
     * @param {string} ackId
     * @param {string} status
     * @param {string} [notes]
     */
    async acknowledgeWork(ackId, status, notes) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        const response = await fetch(`${API_BASE}/api/work/acknowledgments/${ackId}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ status, notes })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to acknowledge work');
        }

        return await response.json();
    },

    /**
     * Update a labourer's rate per meter
     * @param {string} labourerId
     * @param {number} rate
     */
    async updateLabourerRate(labourerId, rate) {
        const { error } = await supabase
            .from('labourers')
            .update({ rate_per_meter: rate })
            .eq('id', labourerId);

        if (error) throw error;
    },

    /**
     * Fetch work entries for a project on a specific date
     * @param {string} projectId 
     * @param {string} date (YYYY-MM-DD)
     */
    async getProjectEntriesByDate(projectId, date) {
        const { data, error } = await supabase
            .from('work_entries')
            .select('*')
            .eq('project_id', projectId)
            .eq('date', date)
            .eq('is_deleted', false);
        
        return { data, error };
    },

    /**
     * Update status of a work entry
     * @param {string} id
     * @param {string} status
     * @param {string} [rejectedReason]
     */
    async updateWorkStatus(id, status, rejectedReason) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            throw new Error("Authentication token required to update status");
        }

        const response = await fetch(`${API_BASE}/api/work/${id}/status`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({ status, rejected_reason: rejectedReason })
        });

        if (!response.ok) {
            const errorData = await response.json();
            const msg = errorData.message || errorData.error || 'Failed to update status';
            const details = errorData.details ? ` (${errorData.details})` : '';
            const hint = errorData.hint ? ` [Hint: ${errorData.hint}]` : '';
            throw new Error(`${msg}${details}${hint}`);
        }

        return await response.json();
    },

    /**
     * Delete a work entry (Soft Delete)
     * @param {string} id
     */
    async deleteWorkEntry(id) {
        const { data: { session } } = await supabase.auth.getSession();
        const token = session?.access_token;

        if (!token) {
            throw new Error("Authentication token required to delete work entry");
        }

        const response = await fetch(`${API_BASE}/api/work/${id}`, {
            method: 'DELETE',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to delete work entry');
        }

        return await response.json();
    },

    /**
     * Upload work evidence photo to Supabase Storage
     * @param {File} file - The image file to upload
     * @param {string} userId - User ID for the folder name
     * @param {string} type - 'before' or 'after' or 'general'
     * @returns {Promise<string>} The public URL of the uploaded image
     */
    async uploadFile(file, userId, type) {
        if (!file || !file.type?.startsWith('image/')) {
            throw new Error('Only image files are allowed for work evidence');
        }
        const MAX_SIZE_BYTES = 10 * 1024 * 1024;
        if (file.size > MAX_SIZE_BYTES) {
            throw new Error('Image size must be 10 MB or smaller');
        }
        const extMap = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };
        const namePart = file.name && file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
        const fileExt = extMap[file.type] || namePart || 'jpg';
        const fileName = `${userId}/${type}_${Date.now()}.${fileExt}`;
        const filePath = fileName;

        const { data, error } = await supabase.storage
            .from('work-evidence')
            .upload(filePath, file);

        if (error) throw error;

        const { data: { publicUrl } } = supabase.storage
            .from('work-evidence')
            .getPublicUrl(data.path);

        return publicUrl;
    }
};
