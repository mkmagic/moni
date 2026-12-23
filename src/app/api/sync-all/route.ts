// Starts a server-side "Sync all" (POST) and reports its progress (GET). The
// batch runs in this process after the 202, so the browser may go away.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSessionFromRequest } from "@/domain/auth";
import { getCredentialKey } from "@/lib/auth/cred-window";
import { createSyncBatch, getSyncAllStatus } from "@/lib/auth/sync-batch-store";
import { runSyncBatch } from "@/lib/sync-batch";

const Body = z.object({ connectionIds: z.array(z.uuid()).min(1).max(50) }).strict();

export async function POST(req: NextRequest): Promise<NextResponse> {
  const session = getSessionFromRequest(req);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });
  const credentialKey = getCredentialKey(session.id);
  if (!credentialKey)
    return NextResponse.json({ error: "credential_window_locked" }, { status: 423 });
  const batch = createSyncBatch({
    sessionId: session.id,
    userId: session.userId,
    connectionIds: [...new Set(parsed.data.connectionIds)],
    dataKey: session.dataKey,
    credentialKey,
  });
  if (!batch) return NextResponse.json({ error: "sync_already_in_progress" }, { status: 409 });
  void runSyncBatch(batch);
  return NextResponse.json({ ok: true }, { status: 202 });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const session = getSessionFromRequest(req);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json({ sync: getSyncAllStatus(session.userId) });
}
