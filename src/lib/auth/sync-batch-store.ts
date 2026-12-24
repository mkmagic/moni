// In-memory "Sync all" batches — the third holder of key material in RAM,
// beside session-store.ts and cred-window.ts.
//
// A batch outlives the browser that started it, and may outlive the 10-minute
// credential window too (several slow banks in a row), so it owns COPIES of the
// data and credential keys rather than borrowing either window's buffer. That
// makes wiping them this module's job: the credential key goes as soon as the
// last connection has started, both go when the batch ends, and logout or
// account deletion (src/domain/auth.ts's endSession) cancels the batch and
// wipes both at once.
import { wipe } from "@/lib/crypto";
import type { SyncAllStatus } from "@/lib/sync-client";

export interface SyncBatch {
  sessionId: string;
  userId: string;
  connectionIds: string[];
  /** Tier-0 copies, zeroed on every exit path. */
  dataKey: Buffer;
  credentialKey: Buffer;
  /** Once set, no further connection may start; the keys are already zeroed. */
  cancelled: boolean;
  /** What the browser polls. Carries no key material. */
  status: SyncAllStatus;
}

// Survives Next.js dev HMR and per-route bundling, like the sibling stores.
// Keyed by user: one batch at a time each, whichever device started it.
const globalStore = globalThis as unknown as { __moniSyncBatches?: Map<string, SyncBatch> };
const store: Map<string, SyncBatch> = (globalStore.__moniSyncBatches ??= new Map());

/** Registers a batch holding its own key copies, or null if one is running. */
export function createSyncBatch(input: {
  sessionId: string;
  userId: string;
  connectionIds: string[];
  dataKey: Buffer;
  credentialKey: Buffer;
}): SyncBatch | null {
  if (store.get(input.userId)?.status.running) return null;
  const batch: SyncBatch = {
    ...input,
    dataKey: Buffer.from(input.dataKey),
    credentialKey: Buffer.from(input.credentialKey),
    cancelled: false,
    status: {
      running: true,
      total: input.connectionIds.length,
      current: null,
      results: [],
      quotes: null,
    },
  };
  store.set(input.userId, batch);
  return batch;
}

/** The user's running or most recently finished batch. */
export function getSyncAllStatus(userId: string): SyncAllStatus | null {
  return store.get(userId)?.status ?? null;
}

/** Ends a batch and wipes both keys. Idempotent. */
export function finishSyncBatch(batch: SyncBatch): void {
  wipe(batch.dataKey);
  wipe(batch.credentialKey);
  batch.status.current = null;
  batch.status.running = false;
}

/** Stops any batch `sessionId` started. A child already running finishes on the
 * key copies it was handed, exactly as a single sync does after logout. */
export function cancelSyncBatchForSession(sessionId: string): void {
  for (const [userId, batch] of store) {
    if (batch.sessionId !== sessionId) continue;
    batch.cancelled = true;
    finishSyncBatch(batch);
    store.delete(userId);
  }
}
