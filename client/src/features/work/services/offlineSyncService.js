import { get, set, update, del } from 'idb-keyval';
import { workService } from './workService';

const QUEUE_KEY = 'offline-work-entry-queue';
const FAILED_QUEUE_KEY = 'offline-work-entry-failed';
const MAX_ATTEMPTS = 5;

let syncInProgress = false;
let listenersBound = false;

function createOfflineId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `offline-${crypto.randomUUID()}`;
    }
    return `offline-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function stripInternalMeta(entry) {
    const clean = {};
    for (const [key, value] of Object.entries(entry || {})) {
        if (!key.startsWith('_')) {
            clean[key] = value;
        }
    }
    return clean;
}

export const offlineSyncService = {
    async enqueueWorkEntry(entryData) {
        const offlineId = createOfflineId();
        await update(QUEUE_KEY, (val) => {
            const queue = Array.isArray(val) ? val : [];
            queue.push({
                ...stripInternalMeta(entryData),
                _type: 'single',
                _offline_id: offlineId,
                _timestamp: new Date().toISOString(),
                _attempts: 0
            });
            return queue;
        });

        if (navigator.onLine) {
            this.syncQueue();
        }
        return offlineId;
    },

    async enqueueBulkWorkEntries(entriesData) {
        const offlineId = createOfflineId();
        await update(QUEUE_KEY, (val) => {
            const queue = Array.isArray(val) ? val : [];
            queue.push({
                _type: 'bulk',
                _entries: (entriesData || []).map(stripInternalMeta),
                _offline_id: offlineId,
                _timestamp: new Date().toISOString(),
                _attempts: 0
            });
            return queue;
        });

        if (navigator.onLine) {
            this.syncQueue();
        }
        return offlineId;
    },

    async cacheMetadata(key, data) {
        await set(`cache-${key}`, {
            data,
            _timestamp: new Date().toISOString()
        });
    },

    async getCachedMetadata(key) {
        const cached = await get(`cache-${key}`);
        return cached?.data || null;
    },

    async getQueue() {
        return (await get(QUEUE_KEY)) || [];
    },

    async getFailedQueue() {
        return (await get(FAILED_QUEUE_KEY)) || [];
    },

    async clearQueue() {
        await del(QUEUE_KEY);
    },

    async getPendingCount() {
        const queue = await this.getQueue();
        return queue.length;
    },

    async syncQueue() {
        if (!navigator.onLine || syncInProgress) {
            return { synced: 0, remaining: (await this.getQueue()).length, failed: 0 };
        }

        syncInProgress = true;
        let syncedCount = 0;
        let failedCount = 0;
        const remainingQueue = [];
        const newlyFailed = [];

        try {
            const queue = await this.getQueue();
            if (queue.length === 0) {
                return { synced: 0, remaining: 0, failed: 0 };
            }

            const now = Date.now();
            for (const entry of queue) {
                const attempts = entry._attempts || 0;

                if (entry._next_retry_at && now < entry._next_retry_at) {
                    remainingQueue.push(entry);
                    continue;
                }

                try {
                    if (entry._type === 'bulk') {
                        await workService.createBulkWorkEntries(entry._entries || []);
                    } else {
                        await workService.createWorkEntry(stripInternalMeta(entry));
                    }
                    syncedCount++;
                } catch (err) {
                    const nextAttempts = attempts + 1;
                    console.error('[OfflineSync] Failed to sync entry:', err.message);
                    if (nextAttempts >= MAX_ATTEMPTS) {
                        failedCount++;
                        newlyFailed.push({
                            ...entry,
                            _attempts: nextAttempts,
                            _last_error: err.message,
                            _failed_at: new Date().toISOString()
                        });
                    } else {
                        // Exponential backoff capped at 5 minutes
                        const backoffMs = Math.min(300000, 2000 * Math.pow(2, nextAttempts - 1));
                        remainingQueue.push({
                            ...entry,
                            _attempts: nextAttempts,
                            _last_error: err.message,
                            _next_retry_at: now + backoffMs
                        });
                    }
                }
            }

            await set(QUEUE_KEY, remainingQueue);
            if (newlyFailed.length > 0) {
                await update(FAILED_QUEUE_KEY, (val) => [
                    ...(Array.isArray(val) ? val : []),
                    ...newlyFailed
                ]);
            }

            if (syncedCount > 0) {
                window.dispatchEvent(new CustomEvent('offline-sync-complete', {
                    detail: { count: syncedCount, remaining: remainingQueue.length, failed: failedCount }
                }));
            }

            return { synced: syncedCount, remaining: remainingQueue.length, failed: failedCount };
        } finally {
            syncInProgress = false;
        }
    },

    setupListeners() {
        if (listenersBound || typeof window === 'undefined') return;
        listenersBound = true;
        window.addEventListener('online', () => {
            this.syncQueue();
        });
    }
};

offlineSyncService.setupListeners();
