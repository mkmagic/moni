"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchSyncAllStatus,
  startSyncAll,
  waitForSyncAll,
  type SyncAllStatus,
} from "@/lib/sync-client";
import { armWithPasskey } from "@/lib/passkey-client";

/**
 * Bulk sync runs on the SERVER (src/lib/sync-batch.ts), one connection at a
 * time. This hook only starts it and reports progress: once started, closing
 * the tab or locking the phone changes nothing, and a page opened while a batch
 * is running picks its progress up on mount.
 *
 * Lives here rather than in the connections list because the dashboard shows
 * the same batch, and a second copy of the 423-means-arm rule would drift.
 */
export type SyncAllState =
  | { kind: "idle" }
  /** `accepted`: the server has the batch, so the browser may now go away. */
  | { kind: "running"; accepted: boolean; done: number; total: number }
  /** The credential window is closed; nothing starts until `arm()`. */
  | { kind: "locked"; ids: string[] };

export interface SyncAllCallbacks {
  onRunStarted?: (connectionId: string) => void;
  onRunFinished?: (
    connectionId: string,
    status: "succeeded" | "failed",
    error: string | null,
  ) => void;
  /** The server refused or could not be reached; nothing is running. */
  onStartFailed?: (message: string) => void;
  /** Unlocking failed (cancelled, unenrolled device, RP ID mismatch). `message`
   * is showable verbatim. */
  onArmRejected?: (connectionId: string, message: string) => void;
  onChainFinished?: () => void;
}

export function useSyncAll(callbacks: SyncAllCallbacks = {}) {
  const [state, setState] = useState<SyncAllState>({ kind: "idle" });
  /** Re-entry guard, in a ref rather than state because it must be readable
   * and writable BETWEEN renders — `arm()` awaits the network while its prompt
   * is still on screen and enabled. */
  const busy = useRef(false);
  /** Identifies the current mount, so polling stops on unmount and a remount
   * doesn't inherit the previous one's loop. */
  const mount = useRef<object | null>(null);
  const latest = useRef(callbacks);
  useEffect(() => {
    latest.current = callbacks;
  });

  const follow = useCallback(async () => {
    const mine = mount.current;
    busy.current = true;
    let reported = 0;
    let current: string | null = null;
    const report = (status: SyncAllStatus) => {
      for (const run of status.results.slice(reported))
        latest.current.onRunFinished?.(run.connectionId, run.status, run.error);
      reported = status.results.length;
      if (status.current && status.current !== current)
        latest.current.onRunStarted?.(status.current);
      current = status.current;
      // Every connection is done while prices refresh; stay on "N of N".
      setState({
        kind: "running",
        accepted: true,
        done: Math.min(reported, status.total - 1),
        total: status.total,
      });
    };
    await waitForSyncAll(report, () => mount.current !== mine);
    if (mount.current !== mine) return;
    busy.current = false;
    setState({ kind: "idle" });
    latest.current.onChainFinished?.();
  }, []);

  useEffect(() => {
    const mine = {};
    mount.current = mine;
    busy.current = false;
    void fetchSyncAllStatus()
      .then((status) => {
        if (mount.current === mine && !busy.current && status?.running) void follow();
      })
      .catch(() => undefined);
    return () => {
      mount.current = null;
    };
  }, [follow]);

  async function begin(ids: string[]) {
    busy.current = true;
    setState({ kind: "running", accepted: false, done: 0, total: ids.length });
    const started = await startSyncAll(ids);
    if (started.kind === "started") return follow();
    busy.current = false;
    if (started.kind === "locked") {
      setState({ kind: "locked", ids });
      return;
    }
    setState({ kind: "idle" });
    latest.current.onStartFailed?.(started.message);
  }

  return {
    state,
    start(ids: string[]) {
      if (busy.current || ids.length === 0) return;
      void begin(ids);
    },
    async arm() {
      if (busy.current || state.kind !== "locked") return;
      busy.current = true;
      const { ids } = state;
      const armed = await armWithPasskey().catch(
        () => ({ ok: false, message: "Could not reach the server" }) as const,
      );
      if (!armed.ok) {
        busy.current = false;
        setState({ kind: "idle" });
        latest.current.onArmRejected?.(ids[0], armed.message);
        return;
      }
      void begin(ids);
    },
  };
}
