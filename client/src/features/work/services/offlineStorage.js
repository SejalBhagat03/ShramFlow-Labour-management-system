// Offline Storage Service using IndexedDB for work claims
// Designed for unreliable rural connectivity

import { supabase } from "@/api/supabase";

const DB_NAME = "ShramFlowOffline";
const DB_VERSION = 1;
const STORE_NAME = "workClaims";
const MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 300000; // 5 minutes

class OfflineStorageService {
    constructor() {
        this.db = null;
        this.isOnline = typeof navigator === "undefined" ? true : navigator.onLine;
        this.syncInProgress = false;
        this.listeners = new Set();

        if (typeof indexedDB !== "undefined") {
            this.initDB().catch(() => {});
        }

        if (typeof window !== "undefined") {
            // Listen to online/offline events
            window.addEventListener("online", () => {
                this.isOnline = true;
                this.syncPendingClaims();
            });

            window.addEventListener("offline", () => {
                this.isOnline = false;
            });
        }
    }

    async initDB() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = () => reject(request.error);

            request.onsuccess = () => {
                this.db = request.result;
                resolve(this.db);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;

                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    const store = db.createObjectStore(STORE_NAME, { keyPath: "localId" });
                    store.createIndex("syncStatus", "syncStatus", { unique: false });
                    store.createIndex("labourerId", "labourerId", { unique: false });
                    store.createIndex("date", "date", { unique: false });
                }
            };
        });
    }

    async getDB() {
        if (this.db) return this.db;
        return this.initDB();
    }

    // Generate unique local ID
    generateLocalId() {
        return `local_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }

    // Convert File to base64 for offline storage
    async fileToBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.readAsDataURL(file);
            reader.onload = () => resolve(reader.result);
            reader.onerror = (error) => reject(error);
        });
    }

    // Convert base64 to Blob for upload
    base64ToBlob(base64) {
        const parts = base64.split(";base64,");
        const contentType = parts[0].split(":")[1];
        const raw = window.atob(parts[1]);
        const rawLength = raw.length;
        const uInt8Array = new Uint8Array(rawLength);

        for (let i = 0; i < rawLength; ++i) {
            uInt8Array[i] = raw.charCodeAt(i);
        }

        return new Blob([uInt8Array], { type: contentType });
    }

    // Save work claim offline
    async saveOfflineClaim(claim) {
        const db = await this.getDB();
        const localId = this.generateLocalId();

        const fullClaim = {
            ...claim,
            localId,
            syncStatus: "pending",
            attempts: 0,
            nextRetryAt: null,
            serverRecord: null,
            createdAt: new Date().toISOString(),
            lastSyncAttempt: null,
            syncError: null,
        };

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readwrite");
            const store = transaction.objectStore(STORE_NAME);
            const request = store.put(fullClaim);

            request.onsuccess = () => {
                this.notifyListeners();
                // Try to sync immediately if online
                if (this.isOnline) {
                    this.syncPendingClaims();
                }
                resolve(localId);
            };
            request.onerror = () => reject(request.error);
        });
    }

    // Get all offline claims
    async getAllClaims() {
        const db = await this.getDB();

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readonly");
            const store = transaction.objectStore(STORE_NAME);
            const request = store.getAll();

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    // Get pending (unsynced) claims
    async getPendingClaims() {
        const db = await this.getDB();

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readonly");
            const store = transaction.objectStore(STORE_NAME);
            const index = store.index("syncStatus");
            const request = index.getAll("pending");

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    // Get failed claims (includes permanently failed and conflict records)
    async getFailedClaims() {
        const db = await this.getDB();

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readonly");
            const store = transaction.objectStore(STORE_NAME);
            const index = store.index("syncStatus");
            const request = index.getAll("failed");

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    // Get conflict claims awaiting supervisor/worker review
    async getConflictClaims() {
        const all = await this.getAllClaims();
        return (all || []).filter((c) => c.syncStatus === "conflict");
    }

    // Update claim fields safely without changing IndexedDB schema version
    async patchClaim(localId, patch) {
        const db = await this.getDB();

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readwrite");
            const store = transaction.objectStore(STORE_NAME);
            const getRequest = store.get(localId);

            getRequest.onsuccess = () => {
                const claim = getRequest.result;
                if (claim) {
                    const updated = { ...claim, ...patch };
                    const putRequest = store.put(updated);
                    putRequest.onsuccess = () => {
                        this.notifyListeners();
                        resolve(updated);
                    };
                    putRequest.onerror = () => reject(putRequest.error);
                } else {
                    resolve(null);
                }
            };
            getRequest.onerror = () => reject(getRequest.error);
        });
    }

    // Update claim status
    async updateClaimStatus(localId, status, error, extra = {}) {
        return this.patchClaim(localId, {
            syncStatus: status,
            lastSyncAttempt: new Date().toISOString(),
            syncError: error ?? null,
            ...extra,
        });
    }

    // Reset a failed/conflict claim so the user can retry manually
    async retryClaim(localId, { forceOverwrite = false } = {}) {
        const updates = {
            syncStatus: "pending",
            attempts: 0,
            nextRetryAt: null,
            syncError: null,
            serverRecord: null,
        };
        if (forceOverwrite) {
            updates.baseUpdatedAt = null;
        }
        const updated = await this.patchClaim(localId, updates);
        if (updated && this.isOnline) {
            await this.syncPendingClaims();
        }
        return updated;
    }

    // Discard a failed/conflict claim explicitly
    async discardClaim(localId) {
        return this.deleteClaim(localId);
    }

    // Delete synced claim
    async deleteClaim(localId) {
        const db = await this.getDB();

        return new Promise((resolve, reject) => {
            const transaction = db.transaction([STORE_NAME], "readwrite");
            const store = transaction.objectStore(STORE_NAME);
            const request = store.delete(localId);

            request.onsuccess = () => {
                this.notifyListeners();
                resolve();
            };
            request.onerror = () => reject(request.error);
        });
    }

    // Upload photo to storage
    async uploadPhoto(base64, userId, type) {
        const blob = this.base64ToBlob(base64);
        const fileName = `${userId}/${Date.now()}_${type}.jpg`;

        const { error: uploadError } = await supabase.storage.from("work-evidence").upload(fileName, blob);

        if (uploadError) throw uploadError;

        const {
            data: { publicUrl },
        } = supabase.storage.from("work-evidence").getPublicUrl(fileName);

        return publicUrl;
    }

    // Sync a single claim with conflict detection and bounded backoff
    async syncClaim(claim, userId) {
        const attempts = claim.attempts || 0;
        try {
            // Check for concurrent server updates before overwriting
            if (claim.baseUpdatedAt) {
                const { data: existingServer, error: lookupError } = await supabase
                    .from("work_claims")
                    .select("id, updated_at, claimed_meters, status, notes")
                    .eq("labourer_id", claim.labourerId)
                    .eq("date", claim.date)
                    .maybeSingle();

                if (lookupError) throw lookupError;
                if (
                    existingServer?.updated_at &&
                    Date.parse(existingServer.updated_at) !== Date.parse(claim.baseUpdatedAt)
                ) {
                    await this.updateClaimStatus(
                        claim.localId,
                        "conflict",
                        "Server record was updated after this offline claim was created.",
                        { serverRecord: existingServer }
                    );
                    return { outcome: "conflict" };
                }
            }

            let photoUrl = claim.photoUrl;
            let photoUrlAfter = claim.photoUrlAfter;

            // Upload photos if stored as base64 (persist URL back to avoid re-uploading on retry)
            if (claim.photoBase64 && !photoUrl) {
                photoUrl = await this.uploadPhoto(claim.photoBase64, userId, "before");
                await this.patchClaim(claim.localId, { photoUrl });
            }
            if (claim.photoAfterBase64 && !photoUrlAfter) {
                photoUrlAfter = await this.uploadPhoto(claim.photoAfterBase64, userId, "after");
                await this.patchClaim(claim.localId, { photoUrlAfter });
            }

            // Upsert to Supabase
            const { error } = await supabase.from("work_claims").upsert(
                {
                    labourer_id: claim.labourerId,
                    date: claim.date,
                    claimed_meters: claim.claimedMeters,
                    photo_url: photoUrl,
                    photo_url_after: photoUrlAfter,
                    latitude: claim.latitude,
                    longitude: claim.longitude,
                    location_name: claim.locationName,
                    notes: claim.notes,
                    local_id: claim.localId,
                    sync_status: "synced",
                },
                { onConflict: "labourer_id,date" },
            );

            if (error) throw error;

            // Remove from local storage after successful sync
            await this.deleteClaim(claim.localId);
            return { outcome: "synced" };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "Unknown error";
            const nextAttempts = attempts + 1;
            if (nextAttempts >= MAX_ATTEMPTS) {
                await this.updateClaimStatus(claim.localId, "failed", errorMessage, {
                    attempts: nextAttempts,
                    nextRetryAt: null,
                });
            } else {
                const backoffMs = Math.min(MAX_BACKOFF_MS, 2000 * Math.pow(2, nextAttempts - 1));
                await this.updateClaimStatus(claim.localId, "pending", errorMessage, {
                    attempts: nextAttempts,
                    nextRetryAt: Date.now() + backoffMs,
                });
            }
            throw error;
        }
    }

    // Sync all eligible pending claims (respects backoff, retry cap, and auth session)
    async syncPendingClaims() {
        if (this.syncInProgress || !this.isOnline) {
            return { synced: 0, failed: 0, conflicts: 0 };
        }

        this.syncInProgress = true;
        let synced = 0;
        let failed = 0;
        let conflicts = 0;

        try {
            const now = Date.now();
            const pendingClaims = await this.getPendingClaims();
            const eligible = pendingClaims.filter(
                (claim) => (claim.attempts || 0) < MAX_ATTEMPTS && (!claim.nextRetryAt || now >= claim.nextRetryAt)
            );

            if (eligible.length === 0) {
                return { synced: 0, failed: 0, conflicts: 0 };
            }

            // Require an active session; pause without burning attempts if signed out/expired
            const { data: sessionData } = await supabase.auth.getSession();
            const user = sessionData?.session?.user;
            if (!user) {
                return { synced: 0, failed: 0, conflicts: 0, pausedForAuth: true };
            }

            for (const claim of eligible) {
                try {
                    const result = await this.syncClaim(claim, user.id);
                    if (result?.outcome === "conflict") {
                        conflicts++;
                    } else {
                        synced++;
                    }
                } catch {
                    failed++;
                }
            }
        } finally {
            this.syncInProgress = false;
            this.notifyListeners();
        }

        return { synced, failed, conflicts };
    }

    // Get counts for UI display
    async getCounts() {
        const all = await this.getAllClaims();
        const pending = all.filter((c) => c.syncStatus === "pending").length;
        const failed = all.filter((c) => c.syncStatus === "failed").length;
        const conflicts = all.filter((c) => c.syncStatus === "conflict").length;

        return {
            pending,
            failed,
            conflicts,
            synced: Math.max(0, all.length - pending - failed - conflicts),
        };
    }

    // Check if online
    getOnlineStatus() {
        return this.isOnline;
    }

    // Subscribe to changes
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    notifyListeners() {
        this.listeners.forEach((listener) => listener());
    }
}

// Singleton instance
export const offlineStorage = new OfflineStorageService();
