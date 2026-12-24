// Starts ONE credentialed sync (bank scrape, IBKR Flex, or SnapTrade) from keys
// the caller already holds. Shared by the per-connection sync route and the
// server-side "Sync all" batch (src/lib/sync-batch.ts), so both take the same
// slot, the same run guard, and the same key handling.
import {
  getDecryptedCredentials,
  getEncryptedCredentials,
  type ConnectionView,
} from "@/domain/connections";
import {
  computeSyncStartDate,
  markSyncRunFailed,
  startActiveConnectionSyncRun,
} from "@/domain/sync-promotion";
import { getConnectorDefinition } from "@/lib/connectors";
import { startBankSync } from "@/lib/connectors/bank-sync";
import { spawnInvestmentSyncWorker } from "@/lib/investments";
import { acquireScrapeSlot, type ScrapeSlot } from "@/lib/scrape-slot";

export type StartCredentialedSyncResult =
  { ok: true; syncRunId: string } | { ok: false; status: number; error: string };

/** Returns as soon as the worker is launched; `sync_runs` carries the outcome.
 * The caller keeps ownership of its key buffers — they are copied here, before
 * the first await, so a logout that wipes the originals mid-start cannot hand a
 * worker a zeroed key. */
export async function startCredentialedSync(input: {
  userId: string;
  connection: ConnectionView;
  dataKey: Buffer;
  credentialKey: Buffer;
  startDate?: string;
}): Promise<StartCredentialedSyncResult> {
  const { userId, connection } = input;
  if (getConnectorDefinition(connection.connectorId)?.mode !== "credentialed_fetch")
    return { ok: false, status: 400, error: "invalid request" };
  const dataKey = Buffer.from(input.dataKey);
  const credentialKey = Buffer.from(input.credentialKey);
  try {
    // IBKR/SnapTrade credentials are still decrypted parent-side (tracked #92
    // follow-up). The bank path decrypts inside the disposable fetcher, so the
    // parent only reads ciphertext here and never materializes plaintext.
    const isBankScrape =
      connection.connectorId !== "ibkr_flex" && connection.connectorId !== "snaptrade";
    let decrypted: Awaited<ReturnType<typeof getDecryptedCredentials>> = null;
    let encrypted: Awaited<ReturnType<typeof getEncryptedCredentials>> = null;
    if (isBankScrape) {
      encrypted = await getEncryptedCredentials(userId, connection.id);
      if (!encrypted) return { ok: false, status: 404, error: "not found" };
    } else {
      decrypted = await getDecryptedCredentials(userId, connection.id, credentialKey);
      if (!decrypted) return { ok: false, status: 404, error: "not found" };
    }
    // Box-wide concurrency guard (issue #82): a bank scrape peaks ~1.3–1.6 GB RSS
    // (#54) and two do not fit on the 4 GB host — including two started by
    // DIFFERENT users. The advisory-lock slot is cluster-global and independent
    // of RLS, so it serializes scrapes across every tenant without reading any
    // cross-tenant row. Only the scrape path takes it: IBKR/SnapTrade/imports are
    // light and never risk OOM. `startBankSync` releases the slot once the
    // Chrome-bearing fetcher exits; a server crash auto-releases it.
    let slot: ScrapeSlot | null = null;
    if (isBankScrape) {
      slot = await acquireScrapeSlot();
      if (!slot) {
        encrypted!.ciphertext.fill(0);
        return { ok: false, status: 409, error: "sync_already_in_progress" };
      }
    }
    // Once the slot is taken, EVERY exit from here must release it — a throw that
    // leaked it would wedge every future scrape behind a lock nobody unlocks. On
    // the happy bank path `startBankSync` takes ownership and releases the slot
    // when its fetcher exits, so it does not throw; the catch only fires on an
    // early failure (a DB error, a frame-encoding fault) before that handoff.
    try {
      const syncRunId = await startActiveConnectionSyncRun(userId, connection.id);
      if (!syncRunId) {
        slot?.release();
        // A concurrent run won the slot; nothing downstream will consume the
        // ciphertext copy, so clear it rather than abandon it to the GC.
        encrypted?.ciphertext.fill(0);
        return { ok: false, status: 409, error: "connection_unavailable" };
      }
      if (connection.connectorId === "ibkr_flex") {
        const token = Buffer.from(decrypted!.credentials.flexToken ?? "", "utf8");
        const queryId = Buffer.from(decrypted!.credentials.queryId ?? "", "utf8");
        if (!token.length || !queryId.length) {
          token.fill(0);
          queryId.fill(0);
          await markSyncRunFailed(userId, syncRunId, "invalid_credentials");
          return { ok: false, status: 400, error: "invalid request" };
        }
        const started = await spawnInvestmentSyncWorker({
          script: "ibkr-worker.mts",
          metadata: { userId: userId, connectionId: connection.id, syncRunId },
          segments: [Buffer.from(dataKey), token, queryId],
          userId: userId,
          syncRunId,
        });
        if (!started) return { ok: false, status: 500, error: "sync_unavailable" };
      } else if (connection.connectorId === "snaptrade") {
        const clientId = Buffer.from(decrypted!.credentials.clientId ?? "", "utf8");
        const consumerKey = Buffer.from(decrypted!.credentials.consumerKey ?? "", "utf8");
        if (!clientId.length || !consumerKey.length) {
          clientId.fill(0);
          consumerKey.fill(0);
          await markSyncRunFailed(userId, syncRunId, "invalid_credentials");
          return { ok: false, status: 400, error: "invalid request" };
        }
        const started = await spawnInvestmentSyncWorker({
          script: "snaptrade-worker.mts",
          metadata: { userId: userId, connectionId: connection.id, syncRunId },
          segments: [Buffer.from(dataKey), clientId, consumerKey],
          userId: userId,
          syncRunId,
        });
        if (!started) return { ok: false, status: 500, error: "sync_unavailable" };
      } else {
        startBankSync({
          credentialKey: Buffer.from(credentialKey),
          ciphertext: encrypted!.ciphertext,
          dataKey: Buffer.from(dataKey),
          userId: userId,
          connectionId: connection.id,
          connectorId: connection.connectorId,
          syncRunId,
          startDate: input.startDate ?? computeSyncStartDate(connection.lastSyncAt),
          version: encrypted!.version,
          // Non-null on this branch: isBankScrape acquired the slot above.
          slot: slot!,
        });
      }
      return { ok: true, syncRunId };
    } catch (err) {
      // `release()` is idempotent, so this is safe even if startBankSync had
      // already handed the slot to its exit handlers.
      slot?.release();
      throw err;
    }
  } finally {
    dataKey.fill(0);
    credentialKey.fill(0);
  }
}
