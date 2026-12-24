// Server-side "Sync all": after the 202 the browser is never consulted again.
// `node:child_process` is mocked (no real bank login), so each test plays the
// workers itself; everything else — route, keys, sync_runs — is real.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type MockChild = EventEmitter & {
  stdin: EventEmitter & { write: (value: Buffer, cb?: () => void) => void; end: () => void };
  stdout: EventEmitter;
  frame?: Buffer;
  kill: () => boolean;
};
const children = vi.hoisted((): MockChild[] => []);
vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write: (value: Buffer, cb?: () => void) => {
          child.frame = Buffer.from(value);
          cb?.();
        },
        end: () => undefined,
      }),
      stdout: new EventEmitter(),
      kill: () => true,
    }) as MockChild;
    children.push(child);
    return child;
  },
}));
// The real slot is one lock for the whole test database, and other files assume
// it is free; holding it here would fail them. scrape-slot.test.ts and
// bank-sync-concurrency.test.ts cover the real one.
vi.mock("@/lib/scrape-slot", () => {
  let held = false;
  return {
    acquireScrapeSlot: async () => {
      if (held) return null;
      held = true;
      return {
        release: async () => {
          held = false;
        },
      };
    },
  };
});

import { createUser } from "@/domain/registration";
import { createConnection } from "@/domain/connections";
import { endSession, SESSION_COOKIE } from "@/domain/auth";
import { createSession } from "@/lib/auth/session-store";
import { armCredentialWindow, destroyCredentialWindow } from "@/lib/auth/cred-window";
import {
  createSyncBatch,
  finishSyncBatch,
  getSyncAllStatus,
  type SyncBatch,
} from "@/lib/auth/sync-batch-store";
import { decodeBinaryChildFrame, decryptWorkerCredentials } from "@/lib/connectors";
import { acquireScrapeSlot } from "@/lib/scrape-slot";
import { GET, POST } from "@/app/api/sync-all/route";
import { cleanupOwners, enrollTestCredentialKey } from "./helpers";

const users: string[] = [];
const sessions: string[] = [];
afterAll(async () => {
  for (const id of sessions) endSession(id);
  await cleanupOwners(users);
});

async function fresh(label: string, connectionCount: number) {
  const { userId, dataKey } = await createUser(
    `${label}-${randomUUID()}@test.moni`,
    Buffer.from("correct horse battery staple"),
    process.env.MONI_SIGNUP_TOKEN!,
  );
  const sessionId = createSession(userId, dataKey, "ILS");
  users.push(userId);
  sessions.push(sessionId);
  const credentialKey = await enrollTestCredentialKey(userId);
  const ids: string[] = [];
  for (let i = 0; i < connectionCount; i++) {
    const { id } = await createConnection(
      userId,
      "leumi",
      { username: `user-${i}`, password: "hunter2" },
      credentialKey,
    );
    ids.push(id);
  }
  return { userId, sessionId, credentialKey, ids };
}

function request(sessionId: string | null, body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/sync-all", {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(sessionId ? { cookie: `${SESSION_COOKIE}=${sessionId}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function childAt(index: number): Promise<MockChild> {
  await vi.waitFor(() => expect(children.length).toBeGreaterThan(index), { timeout: 10_000 });
  return children[index];
}

function failFetch(child: MockChild, code: string) {
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ code })}\n`));
  child.emit("close", 1, null);
}

/** The username a fetcher's own frame decrypts to — proof its key was live. */
function usernameIn(child: MockChild): string {
  const { metadata, segments } = decodeBinaryChildFrame(child.frame!);
  return decryptWorkerCredentials(segments[0], segments[1], {
    rowId: String(metadata.connectionId),
    version: Number(metadata.version),
  }).username;
}

describe("POST /api/sync-all", () => {
  it("needs a session, a valid body, and an open credential window", async () => {
    const s = await fresh("all-gates", 1);
    expect((await POST(request(null, { connectionIds: s.ids }))).status).toBe(401);
    expect((await GET(request(null))).status).toBe(401);
    expect((await POST(request(s.sessionId, { connectionIds: [] }))).status).toBe(400);
    expect((await POST(request(s.sessionId, { connectionIds: s.ids }))).status).toBe(423);
    expect(getSyncAllStatus(s.userId)).toBeNull();
  });

  it("runs every connection with no further request, past the window's expiry and a failure", async () => {
    const s = await fresh("all-chain", 2);
    armCredentialWindow(s.sessionId, s.userId, Buffer.from(s.credentialKey));
    const base = children.length;

    expect((await POST(request(s.sessionId, { connectionIds: s.ids }))).status).toBe(202);
    const first = await childAt(base);
    expect((await POST(request(s.sessionId, { connectionIds: s.ids }))).status).toBe(409);
    // The 10-minute window closes while the first bank is still going.
    destroyCredentialWindow(s.sessionId);
    expect(children.length).toBe(base + 1);
    failFetch(first, "login_failed");

    const second = await childAt(base + 1);
    expect(usernameIn(first)).toBe("user-0");
    expect(usernameIn(second)).toBe("user-1");
    failFetch(second, "scrape_failed");

    await vi.waitFor(() => expect(getSyncAllStatus(s.userId)?.running).toBe(false), {
      timeout: 10_000,
    });
    const { sync } = await (await GET(request(s.sessionId))).json();
    expect(sync).toMatchObject({
      total: 2,
      current: null,
      results: [
        { connectionId: s.ids[0], status: "failed", error: "login_failed" },
        { connectionId: s.ids[1], status: "failed", error: "scrape_failed" },
      ],
      quotes: { kind: "not_configured" },
    });
    expect(JSON.stringify(sync)).not.toContain("Key");
  }, 30_000);

  it("waits for another user's scrape instead of failing", async () => {
    const s = await fresh("all-slot", 1);
    armCredentialWindow(s.sessionId, s.userId, Buffer.from(s.credentialKey));
    const base = children.length;
    const slot = (await acquireScrapeSlot())!;
    expect(slot).not.toBeNull();
    await POST(request(s.sessionId, { connectionIds: s.ids }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(children.length).toBe(base);
    expect(getSyncAllStatus(s.userId)).toMatchObject({ running: true, results: [] });
    await slot.release();
    failFetch(await childAt(base), "scrape_failed");
  }, 30_000);

  it("logout stops the batch before the next connection", async () => {
    const s = await fresh("all-logout", 2);
    armCredentialWindow(s.sessionId, s.userId, Buffer.from(s.credentialKey));
    const base = children.length;
    await POST(request(s.sessionId, { connectionIds: s.ids }));
    const first = await childAt(base);
    endSession(s.sessionId);
    failFetch(first, "scrape_failed");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(children.length).toBe(base + 1);
    expect(getSyncAllStatus(s.userId)).toBeNull();
  }, 30_000);
});

describe("sync batch keys", () => {
  const make = (sessionId: string): SyncBatch =>
    createSyncBatch({
      sessionId,
      userId: randomUUID(),
      connectionIds: [randomUUID()],
      dataKey: Buffer.alloc(32, 1),
      credentialKey: Buffer.alloc(32, 2),
    })!;
  const zero = Buffer.alloc(32);

  it("are copies, wiped on finish and on logout", () => {
    const finished = make("finish-session");
    finishSyncBatch(finished);
    const cancelled = make("logout-session");
    const other = make("other-session");
    endSession("logout-session");
    for (const batch of [finished, cancelled]) {
      expect(batch.dataKey.equals(zero)).toBe(true);
      expect(batch.credentialKey.equals(zero)).toBe(true);
    }
    expect(cancelled.cancelled).toBe(true);
    expect(other.credentialKey.equals(zero)).toBe(false);
    finishSyncBatch(other);
  });
});
