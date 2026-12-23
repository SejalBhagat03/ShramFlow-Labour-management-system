import { describe, it, expect, vi, beforeEach } from 'vitest';

const idbStore = new Map();

vi.mock('idb-keyval', () => ({
    get: vi.fn(async (key) => idbStore.get(key)),
    set: vi.fn(async (key, val) => { idbStore.set(key, val); }),
    update: vi.fn(async (key, updater) => {
        const next = updater(idbStore.get(key));
        idbStore.set(key, next);
        return next;
    }),
    del: vi.fn(async (key) => { idbStore.delete(key); }),
}));

const mockCreateWorkEntry = vi.fn();
const mockCreateBulkWorkEntries = vi.fn();

vi.mock('../workService', () => ({
    workService: {
        createWorkEntry: (...args) => mockCreateWorkEntry(...args),
        createBulkWorkEntries: (...args) => mockCreateBulkWorkEntries(...args),
    }
}));

const mockGetSession = vi.fn();
const mockFrom = vi.fn();

vi.mock('@/api/supabase', () => ({
    supabase: {
        auth: {
            getSession: (...args) => mockGetSession(...args),
        },
        storage: {
            from: () => ({
                upload: vi.fn(async () => ({ error: null })),
                getPublicUrl: () => ({ data: { publicUrl: 'https://cdn.example/photo.jpg' } }),
            }),
        },
        from: (...args) => mockFrom(...args),
    }
}));

import { offlineSyncService } from '../offlineSyncService';
import { offlineStorage } from '../offlineStorage';

describe('offlineSyncService (work-entry queue)', () => {
    beforeEach(() => {
        idbStore.clear();
        mockCreateWorkEntry.mockReset();
        mockCreateBulkWorkEntries.mockReset();
        Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    });

    it('assigns idempotency key to legacy queued entries, strips _ meta, and sets skipOfflineEnqueue', async () => {
        idbStore.set('offline-work-entry-queue', [
            { labourer_id: 'lab-1', date: '2026-12-23', meters: 4, _attempts: 0 }
        ]);
        mockCreateWorkEntry.mockResolvedValue({ id: 'we-1' });

        const result = await offlineSyncService.syncQueue();

        expect(result.synced).toBe(1);
        expect(mockCreateWorkEntry).toHaveBeenCalledTimes(1);
        const [payload, opts] = mockCreateWorkEntry.mock.calls[0];
        expect(payload).toEqual({ labourer_id: 'lab-1', date: '2026-12-23', meters: 4 });
        expect(opts.skipOfflineEnqueue).toBe(true);
        expect(typeof opts.idempotencyKey).toBe('string');
        expect(opts.idempotencyKey.startsWith('offline-')).toBe(true);
        expect(await offlineSyncService.getQueue()).toHaveLength(0);
    });

    it('moves permanent 409 conflicts straight to failed bucket and supports manual retry/discard', async () => {
        idbStore.set('offline-work-entry-queue', [
            { labourer_id: 'lab-1', date: '2026-12-23', meters: 3, _offline_id: 'offline-c1', _attempts: 0 }
        ]);
        const conflictErr = new Error('Conflict');
        conflictErr.status = 409;
        conflictErr.code = 'CONFLICT';
        conflictErr.serverRecord = { id: 'we-1', meters: 5 };
        mockCreateWorkEntry.mockRejectedValueOnce(conflictErr);

        const res1 = await offlineSyncService.syncQueue();
        expect(res1.failed).toBe(1);

        const failed = await offlineSyncService.getFailedQueue();
        expect(failed).toHaveLength(1);
        expect(failed[0]._error_code).toBe('CONFLICT');
        expect(failed[0]._server_record).toEqual({ id: 'we-1', meters: 5 });

        const counts = await offlineSyncService.getCounts();
        expect(counts.conflicts).toBe(1);

        mockCreateWorkEntry.mockResolvedValueOnce({ id: 'we-1' });
        const retried = await offlineSyncService.retryFailedItem('offline-c1');
        expect(retried).toBe(true);
        expect(await offlineSyncService.getFailedQueue()).toHaveLength(0);
    });

    it('pauses on 401 without burning retry attempts', async () => {
        idbStore.set('offline-work-entry-queue', [
            { labourer_id: 'lab-1', date: '2026-12-23', meters: 2, _offline_id: 'offline-auth-1', _attempts: 0 }
        ]);
        const authErr = new Error('Unauthorized');
        authErr.status = 401;
        mockCreateWorkEntry.mockRejectedValueOnce(authErr);

        const res = await offlineSyncService.syncQueue();
        expect(res.pausedForAuth).toBe(true);
        const queue = await offlineSyncService.getQueue();
        expect(queue).toHaveLength(1);
        expect(queue[0]._attempts).toBe(0);
    });

    it('applies exponential backoff on transient 500 errors and caps retries at 5', async () => {
        idbStore.set('offline-work-entry-queue', [
            { labourer_id: 'lab-1', date: '2026-12-23', meters: 2, _offline_id: 'offline-500-1', _attempts: 0 }
        ]);
        const serverErr = new Error('Server busy');
        serverErr.status = 500;
        mockCreateWorkEntry.mockRejectedValue(serverErr);

        await offlineSyncService.syncQueue();
        const afterOne = await offlineSyncService.getQueue();
        expect(afterOne).toHaveLength(1);
        expect(afterOne[0]._attempts).toBe(1);
        expect(afterOne[0]._next_retry_at).toBeGreaterThan(Date.now());

        // Immediate retry should respect backoff and not call API again
        await offlineSyncService.syncQueue();
        expect(mockCreateWorkEntry).toHaveBeenCalledTimes(1);

        // Simulate final attempt reaching MAX_ATTEMPTS (5)
        idbStore.set('offline-work-entry-queue', [
            { labourer_id: 'lab-1', date: '2026-12-23', meters: 2, _offline_id: 'offline-500-1', _attempts: 4 }
        ]);
        await offlineSyncService.syncQueue();
        expect(await offlineSyncService.getQueue()).toHaveLength(0);
        expect(await offlineSyncService.getFailedQueue()).toHaveLength(1);

        const discarded = await offlineSyncService.discardFailedItem('offline-500-1');
        expect(discarded).toBe(true);
        expect(await offlineSyncService.getFailedQueue()).toHaveLength(0);
    });

    it('prevents duplicate concurrent sync execution', async () => {
        idbStore.set('offline-work-entry-queue', [
            { _type: 'bulk', _entries: [{ labourer_id: 'lab-1', date: '2026-12-23', meters: 2 }], _offline_id: 'offline-bulk-1', _attempts: 0 }
        ]);
        let resolveCall;
        let markStarted;
        const started = new Promise((r) => { markStarted = r; });
        mockCreateBulkWorkEntries.mockImplementation(() => new Promise((r) => {
            resolveCall = r;
            markStarted();
        }));

        const p1 = offlineSyncService.syncQueue();
        const p2 = offlineSyncService.syncQueue();
        await started;
        resolveCall([{ id: 'we-bulk-1' }]);
        await Promise.all([p1, p2]);

        expect(mockCreateBulkWorkEntries).toHaveBeenCalledTimes(1);
        expect(mockCreateBulkWorkEntries.mock.calls[0][1]).toEqual({
            skipOfflineEnqueue: true,
            idempotencyKey: 'offline-bulk-1'
        });
    });
});

describe('offlineStorage (rural photo claims conflict & retry bounds)', () => {
    beforeEach(() => {
        mockGetSession.mockReset();
        mockFrom.mockReset();
        offlineStorage.isOnline = true;
        offlineStorage.syncInProgress = false;
    });

    it('marks claim as conflict instead of overwriting newer server record', async () => {
        const upsertSpy = vi.fn(async () => ({ error: null }));
        mockFrom.mockImplementation(() => ({
            select: () => ({
                eq: () => ({
                    eq: () => ({
                        maybeSingle: async () => ({
                            data: { id: 'claim-1', updated_at: '2026-12-23T10:00:00.000Z', claimed_meters: 8 },
                            error: null
                        })
                    })
                })
            }),
            upsert: upsertSpy
        }));

        const updateSpy = vi.spyOn(offlineStorage, 'updateClaimStatus').mockResolvedValue({});
        const res = await offlineStorage.syncClaim({
            localId: 'local_1',
            labourerId: 'lab-1',
            date: '2026-12-23',
            claimedMeters: 5,
            baseUpdatedAt: '2026-12-23T08:00:00.000Z',
            attempts: 0
        }, 'user-1');

        expect(res.outcome).toBe('conflict');
        expect(upsertSpy).not.toHaveBeenCalled();
        expect(updateSpy).toHaveBeenCalledWith(
            'local_1',
            'conflict',
            expect.any(String),
            expect.objectContaining({ serverRecord: expect.objectContaining({ id: 'claim-1' }) })
        );
        updateSpy.mockRestore();
    });

    it('moves claim to failed after 5th failed attempt and pauses when signed out', async () => {
        mockGetSession.mockResolvedValue({ data: { session: null } });
        const pendingSpy = vi.spyOn(offlineStorage, 'getPendingClaims').mockResolvedValue([
            { localId: 'local_2', attempts: 0 }
        ]);
        const paused = await offlineStorage.syncPendingClaims();
        expect(paused.pausedForAuth).toBe(true);
        pendingSpy.mockRestore();

        mockFrom.mockImplementation(() => ({
            upsert: async () => ({ error: new Error('network down') })
        }));
        const updateSpy = vi.spyOn(offlineStorage, 'updateClaimStatus').mockResolvedValue({});
        await expect(offlineStorage.syncClaim({
            localId: 'local_3',
            labourerId: 'lab-1',
            date: '2026-12-23',
            claimedMeters: 3,
            attempts: 4
        }, 'user-1')).rejects.toThrow('network down');

        expect(updateSpy).toHaveBeenCalledWith(
            'local_3',
            'failed',
            'network down',
            expect.objectContaining({ attempts: 5, nextRetryAt: null })
        );
        updateSpy.mockRestore();
    });
});
