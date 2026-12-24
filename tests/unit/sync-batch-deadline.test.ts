// A database call that hangs (rather than fails) must not leave a "Sync all"
// marked running forever, holding its keys and refusing every later one.
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("@/domain/connections", () => ({ getConnection: () => new Promise(() => undefined) }));

import { createSyncBatch, finishSyncBatch } from "@/lib/auth/sync-batch-store";
import { runSyncBatch } from "@/lib/sync-batch";

afterEach(() => vi.useRealTimers());

it("ends the batch and wipes its keys when a step hangs", async () => {
  vi.useFakeTimers();
  const [first, second] = [randomUUID(), randomUUID()];
  const input = {
    sessionId: "hung-session",
    userId: randomUUID(),
    connectionIds: [first, second],
    dataKey: Buffer.alloc(32, 1),
    credentialKey: Buffer.alloc(32, 2),
  };
  const batch = createSyncBatch(input)!;
  void runSyncBatch(batch);
  await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
  expect(createSyncBatch(input)).toBeNull();

  await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
  expect(batch.status).toMatchObject({
    running: false,
    current: null,
    results: [{ connectionId: first, status: "failed" }],
  });
  expect(batch.dataKey.equals(Buffer.alloc(32))).toBe(true);
  expect(batch.credentialKey.equals(Buffer.alloc(32))).toBe(true);
  const next = createSyncBatch(input);
  expect(next).not.toBeNull();
  finishSyncBatch(next!);
});
