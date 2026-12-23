import { get, set, update, del } from 'idb-keyval';
import { workService } from './workService';

// Preserve existing storage keys so queued offline records are never lost on upgrade
const QUEUE_KEY = 'offline-work-entry-queue';
const FAILED_QUEUE_KEY = 'offline-work-entry-failed';
const MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 300000; // 5 minutes
const PERMANENT_CLIENT_STATUSES = new Set([400, 403, 404, 409, 422]);

let syncInProgress = false;
let listenersBound = false;
const subscribers = new Set();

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

function isOnline() {
    return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function notifySubscribers() {
    subscribers.forEach((fn) => {
        try {
            fn();
        } catch {
            // Do not let a UI listener break queue syncing
        }
    });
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

        notifySubscribers();
        if (isOnline()) {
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

        notifySubscribers();
        if (isOnline()) {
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
        const q = await get(QUEUE_KEY);
        return Array.isArray(q) ? q : [];
    },

    async getFailedQueue() {
        const q = await get(FAILED_QUEUE_KEY);
        return Array.isArray(q) ? q : [];
    },

    async clearQueue() {
        await del(QUEUE_KEY);
        notifySubscribers();
    },

    async getPendingCount() {
        const queue = await this.getQueue();
        return queue.length;
    },

    async getCounts() {
        const [queue, failed] = await Promise.all([this.getQueue(), this.getFailedQueue()]);
        const conflicts = failed.filter(item => item?._error_code === 'CONFLICT' || item?._error_status === 409).length;
        return {
            pending: queue.length,
            failed: failed.length,
            conflicts
        };
    },

    async retryFailedItem(offlineId) {
        let found = null;
        await update(FAILED_QUEUE_KEY, (val) => {
            const list = Array.isArray(val) ? val : [];
            const next = [];
            for (const item of list) {
                if (!found && item?._offline_id === offlineId) {
                    found = item;
                } else {
                    next.push(item);
                }
            }
            return next;
        });

        if (!found) return false;

        await update(QUEUE_KEY, (val) => {
            const queue = Array.isArray(val) ? val : [];
            const retryItem = { ...found };
            retryItem._attempts = 0;
            delete retryItem._next_retry_at;
            delete retryItem._failed_at;
            delete retryItem._last_error;
            delete retryItem._error_status;
            delete retryItem._error_code;
            queue.push(retryItem);
            return queue;
        });

        notifySubscribers();
        if (isOnline()) {
            await this.syncQueue();
        }
        return true;
    },

    async discardFailedItem(offlineId) {
        let removed = false;
        await update(FAILED_QUEUE_KEY, (val) => {
            const list = Array.isArray(val) ? val : [];
            const next = list.filter((item) => {
                if (item?._offline_id === offlineId) {
                    removed = true;
                    return false;
                }
                return true;
            });
            return next;
        });
        if (removed) notifySubscribers();
        return removed;
    },

    async syncQueue() {
        if (!isOnline() || syncInProgress) {
            return { synced: 0, remaining: (await this.getQueue()).length, failed: 0, pausedForAuth: false };
        }

        syncInProgress = true;
        let syncedCount = 0;
        let failedCount = 0;
        let pausedForAuth = false;
        const remainingQueue = [];
        const newlyFailed = [];

        try {
            const queue = await this.getQueue();
            if (queue.length === 0) {
                return { synced: 0, remaining: 0, failed: 0, pausedForAuth: false };
            }

            const now = Date.now();
            for (let i = 0; i < queue.length; i++) {
                const rawEntry = queue[i];
                // Lazily assign a stable idempotency key to any legacy queued entry lacking one
                const entry = rawEntry?._offline_id
                    ? rawEntry
                    : { ...rawEntry, _offline_id: createOfflineId() };

                if (pausedForAuth) {
                    remainingQueue.push(entry);
                    continue;
                }

                const attempts = entry._attempts || 0;
                if (entry._next_retry_at && now < entry._next_retry_at) {
                    remainingQueue.push(entry);
                    continue;
                }

                try {
                    const reqOptions = {
                        skipOfflineEnqueue: true,
                        idempotencyKey: entry._offline_id
                    };

                    if (entry._type === 'bulk') {
                        await workService.createBulkWorkEntries(entry._entries || [], reqOptions);
                    } else {
                        await workService.createWorkEntry(stripInternalMeta(entry), reqOptions);
                    }
                    syncedCount++;
                } catch (err) {
                    const status = err?.status;

                    // Pause cleanly on expired auth without burning retry attempts or losing entries
                    if (status === 401) {
                        pausedForAuth = true;
                        remainingQueue.push({
                            ...entry,
                            _last_error: err.message || 'Authentication required'
                        });
                        continue;
                    }

                    const isPermanent = PERMANENT_CLIENT_STATUSES.has(status);
                    const nextAttempts = attempts + 1;
                    console.error('[OfflineSync] Failed to sync entry:', err.message);

                    if (isPermanent || nextAttempts >= MAX_ATTEMPTS) {
                        failedCount++;
                        newlyFailed.push({
                            ...entry,
                            _attempts: nextAttempts,
                            _error_status: status || null,
                            _error_code: err?.code || (status === 409 ? 'CONFLICT' : null),
                            _server_record: err?.serverRecord || null,
                            _last_error: err.message,
                            _failed_at: new Date().toISOString()
                        });
                    } else {
                        const backoffMs = Math.min(MAX_BACKOFF_MS, 2000 * Math.pow(2, nextAttempts - 1));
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

            if ((syncedCount > 0 || failedCount > 0) && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('offline-sync-complete', {
                    detail: { count: syncedCount, remaining: remainingQueue.length, failed: failedCount, pausedForAuth }
                }));
            }

            notifySubscribers();
            return { synced: syncedCount, remaining: remainingQueue.length, failed: failedCount, pausedForAuth };
        } finally {
            syncInProgress = false;
        }
    },

    subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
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
