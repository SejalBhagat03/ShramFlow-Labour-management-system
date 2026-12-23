import { useState, useEffect, useCallback, useRef } from 'react';
import { offlineStorage } from '@/features/work/services/offlineStorage';
import { offlineSyncService } from '@/features/work/services/offlineSyncService';
import { voiceService } from '@/features/ai/services/voiceService';
import { useToast } from '@/features/shared/hooks/use-toast';

/**
 * Unified hook tracking both offline queues:
 *  - offlineStorage: rural photo work claims (IndexedDB ShramFlowOffline)
 *  - offlineSyncService: supervisor/labour work entries & bulk batches (idb-keyval)
 */
export const useOfflineSync = () => {
    const { toast } = useToast();
    const isSyncingRef = useRef(false);
    const [state, setState] = useState({
        isOnline: typeof navigator === 'undefined' ? true : navigator.onLine,
        pendingCount: 0,
        failedCount: 0,
        conflictCount: 0,
        isSyncing: false,
        pendingClaims: [],
    });

    const updateState = useCallback(async () => {
        const [claimCounts, workCounts, pendingClaims] = await Promise.all([
            offlineStorage.getCounts(),
            offlineSyncService.getCounts(),
            offlineStorage.getPendingClaims(),
        ]);

        setState(prev => ({
            ...prev,
            isOnline: offlineStorage.getOnlineStatus(),
            pendingCount: (claimCounts.pending || 0) + (workCounts.pending || 0),
            failedCount: (claimCounts.failed || 0) + (workCounts.failed || 0),
            conflictCount: (claimCounts.conflicts || 0) + (workCounts.conflicts || 0),
            pendingClaims,
        }));
    }, []);

    // Stable sync callback using ref guard so event listeners don't churn on every sync
    const syncNow = useCallback(async () => {
        if (isSyncingRef.current) return;
        isSyncingRef.current = true;

        setState(prev => ({ ...prev, isSyncing: true }));

        try {
            const [claimResult, workResult] = await Promise.all([
                offlineStorage.syncPendingClaims(),
                offlineSyncService.syncQueue(),
            ]);

            const totalSynced = (claimResult?.synced || 0) + (workResult?.synced || 0);
            const totalFailed = (claimResult?.failed || 0) + (workResult?.failed || 0);
            const totalConflicts = claimResult?.conflicts || 0;

            if (totalSynced > 0) {
                toast({
                    title: `${totalSynced} record(s) synced`,
                    description: totalConflicts > 0
                        ? `${totalConflicts} conflict(s) need review.`
                        : totalFailed > 0
                            ? `${totalFailed} failed. Will retry later or review.`
                            : 'All offline records are up to date.',
                });
            } else if (totalConflicts > 0) {
                toast({
                    title: `${totalConflicts} sync conflict(s)`,
                    description: 'A server record changed while offline. Please review before retrying.',
                    variant: 'destructive',
                });
            }
        } catch (error) {
            if (import.meta.env.DEV) console.error('Sync failed:', error);
            toast({
                title: 'Sync failed',
                description: 'Will retry automatically when connection is stable.',
                variant: 'destructive',
            });
        } finally {
            isSyncingRef.current = false;
            setState(prev => ({ ...prev, isSyncing: false }));
            updateState();
        }
    }, [toast, updateState]);

    // Subscribe to both storage queues
    useEffect(() => {
        updateState();

        const unsubClaims = offlineStorage.subscribe(updateState);
        const unsubWork = offlineSyncService.subscribe(updateState);

        const handleOnline = () => {
            setState(prev => ({ ...prev, isOnline: true }));
            toast({
                title: 'Back online',
                description: 'Syncing your offline records...',
            });
            voiceService.speak('synced');
            syncNow();
        };

        const handleOffline = () => {
            setState(prev => ({ ...prev, isOnline: false }));
            toast({
                title: 'Offline',
                description: 'Your work will be saved locally and synced later.',
                variant: 'destructive',
            });
            voiceService.speak('noInternet');
        };

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);

        return () => {
            unsubClaims();
            unsubWork();
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, [updateState, toast, syncNow]);

    // Save work claim (handles online/offline automatically)
    const saveWorkClaim = useCallback(async (claim) => {
        let photoBase64 = null;
        let photoAfterBase64 = null;

        if (claim.photoFile) {
            photoBase64 = await offlineStorage.fileToBase64(claim.photoFile);
        }
        if (claim.photoAfterFile) {
            photoAfterBase64 = await offlineStorage.fileToBase64(claim.photoAfterFile);
        }

        const localId = await offlineStorage.saveOfflineClaim({
            labourerId: claim.labourerId,
            date: claim.date,
            claimedMeters: claim.claimedMeters,
            baseUpdatedAt: claim.baseUpdatedAt || null,
            photoUrl: null,
            photoUrlAfter: null,
            photoBase64,
            photoAfterBase64,
            latitude: claim.latitude || null,
            longitude: claim.longitude || null,
            locationName: claim.locationName || null,
            notes: claim.notes || null,
        });

        const isOffline = !offlineStorage.getOnlineStatus();

        if (isOffline) {
            voiceService.speak('noInternet');
        }

        return { localId, isOffline };
    }, []);

    return {
        ...state,
        syncNow,
        saveWorkClaim,
    };
};
