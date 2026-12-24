// "Sync all", run on the server so it does not need the browser that started
// it: the user unlocks once, the route answers 202, and the phone can be closed.
//
// Still user-triggered and still one connection at a time (each scrape is its
// own headless Chrome). It is an in-process loop, not a job queue: a server
// restart ends it, just as it ends the sessions and keys it depends on.
import { getConnection } from "@/domain/connections";
import { tiingoWorkerConfiguration } from "@/domain/investment-valuation";
import { getSyncRun } from "@/domain/sync-promotion";
import { finishSyncBatch, type SyncBatch } from "@/lib/auth/sync-batch-store";
import { startCredentialedSync } from "@/lib/connectors/credentialed-sync";
import { runTiingoWorker } from "@/lib/investments";
import type { FinishedRun, QuoteRefreshResult } from "@/lib/sync-client";
import { errorLabel, syncLog } from "@/lib/sync-log";

const POLL_MS = 1000;
const SLOT_RETRY_MS = 5000;
/** Another household member's scrape may hold the box-wide slot. Nobody is
 * watching to press the button again, so wait for it — for two full scrapes. */
const SLOT_WAIT_MS = 10 * 60 * 1000;
/** Just past getSyncRun's own 15-minute orphan cutoff, which normally resolves
 * a stuck run first; this only ends the wait if the database stays unreachable. */
const RUN_WAIT_MS = 16 * 60 * 1000;
/** Hard limit on one connection. The two waits above only check the clock
 * between database calls, so a call that hangs would never reach the check. */
const STEP_LIMIT_MS = SLOT_WAIT_MS + RUN_WAIT_MS + 60 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const failed = (error: string): FinishedRun => ({ status: "failed", error });

async function waitForRun(userId: string, syncRunId: string): Promise<FinishedRun> {
  const deadline = Date.now() + RUN_WAIT_MS;
  while (Date.now() < deadline) {
    // One failed read must not abandon the connections still to come.
    const run = await getSyncRun(userId, syncRunId).catch(() => null);
    if (run?.status === "succeeded" || run?.status === "failed")
      return { status: run.status, error: run.error };
    await sleep(POLL_MS);
  }
  return failed("The sync did not finish in time");
}

async function syncOne(
  batch: SyncBatch,
  connectionId: string,
  isLast: boolean,
): Promise<FinishedRun> {
  const connection = await getConnection(batch.userId, connectionId);
  if (!connection) return failed("Connection not found");
  const slotDeadline = Date.now() + SLOT_WAIT_MS;
  for (;;) {
    // Checked with no await before the keys are copied: cancelling zeroes them,
    // and a zeroed data key must never reach a worker.
    if (batch.cancelled) return failed("Sync cancelled");
    const started = await startCredentialedSync({
      userId: batch.userId,
      connection,
      dataKey: batch.dataKey,
      credentialKey: batch.credentialKey,
    });
    if (started.ok) {
      if (isLast) batch.credentialKey.fill(0);
      return waitForRun(batch.userId, started.syncRunId);
    }
    if (started.error === "connection_unavailable")
      return failed("This connection isn't active, so it can't be synced");
    if (started.error !== "sync_already_in_progress") return failed("Could not start sync");
    if (Date.now() >= slotDeadline)
      return failed("Another sync was still running. Try again once it finishes.");
    await sleep(SLOT_RETRY_MS);
  }
}

/** Broker holdings just moved, so the price estimates layered on them are now
 * the stalest thing in the app. Best-effort: never fails the batch. */
async function refreshQuotes(batch: SyncBatch): Promise<QuoteRefreshResult> {
  const token = tiingoWorkerConfiguration();
  if (!token) return { kind: "not_configured" };
  const result = await runTiingoWorker({
    userId: batch.userId,
    dataKey: Buffer.from(batch.dataKey),
    token,
  });
  return result.ok
    ? { kind: "refreshed", attempted: result.attempted, updated: result.updated }
    : { kind: "error" };
}

/** Drives a batch to its end. Never rejects, so a route can leave it running. */
export async function runSyncBatch(batch: SyncBatch): Promise<void> {
  const { connectionIds, status } = batch;
  try {
    for (const [index, connectionId] of connectionIds.entries()) {
      if (batch.cancelled) return;
      status.current = connectionId;
      // Ends the whole batch: if one database call hangs, the next would too.
      const watchdog = setTimeout(() => {
        batch.cancelled = true;
        status.results.push({ connectionId, ...failed("The sync did not finish in time") });
        finishSyncBatch(batch);
      }, STEP_LIMIT_MS);
      // One dead bank must not block the rest.
      const run = await syncOne(batch, connectionId, index === connectionIds.length - 1).catch(
        (error) => {
          syncLog("batch.connection_failed", { error: errorLabel(error) });
          return failed("Could not start sync");
        },
      );
      clearTimeout(watchdog);
      if (batch.cancelled) return;
      status.results.push({ connectionId, ...run });
    }
    status.current = null;
    if (batch.cancelled) return;
    status.quotes = await refreshQuotes(batch).catch(() => ({ kind: "error" }) as const);
  } finally {
    finishSyncBatch(batch);
  }
}
