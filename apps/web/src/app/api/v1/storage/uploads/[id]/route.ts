import { deleteAtGateway, deleteRecords, mayDelete, replicationStatus } from "@/lib/chat/storage";
import { appName, preflight, storageErr, storageJson, storageRate, storageUnauthorized, storageUser } from "@/lib/chat/storage-http";
import { storageIngestUrl, storageStore } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/storage/uploads/<id>: the session, and live copy counts once it is complete. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await storageUser(req);
  if (!user) return storageUnauthorized();
  if (!storageRate(user.id).ok) return storageJson({ error: { code: "rate_limited", message: "slow down" } }, 429);
  const { id } = await params;
  try {
    const up = await storageStore().upload(user.id, id);
    if (!up) return storageJson({ error: { code: "not_found", message: "no such upload on this account" } }, 404);
    const live = up.site_ids.length ? await replicationStatus(storageIngestUrl(), up.site_ids) : { status: "uploading", copies: 0, target: 3, objects: [] };
    // After a delete every object is an empty version: `copies` then counts
    // holders that switched to it (and so dropped the ciphertext).
    const status = up.deleted_at ? (live.copies >= live.target ? "dropped" : "dropping") : live.status;
    return storageJson({ upload_id: up.id, ref: up.root_site_id ? `c0p1:${up.root_site_id}` : null, app: up.app, bytes: up.bytes, ...live, status, deleted_at: up.deleted_at });
  } catch (e) {
    return storageErr(e);
  }
}

/**
 * POST /api/v1/storage/uploads/<id> `{ref, site_ids}`: the app reports what
 * it published (the root `c0p1:` ref and every part's site id), so the status
 * routes can follow replication and the owner sees it on their account page.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await storageUser(req);
  if (!user) return storageUnauthorized();
  if (!storageRate(user.id).ok) return storageJson({ error: { code: "rate_limited", message: "slow down" } }, 429);
  const { id } = await params;
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  try {
    const up = await storageStore().completeUpload(user.id, id, body);
    const live = await replicationStatus(storageIngestUrl(), up.site_ids);
    return storageJson({ upload_id: up.id, ref: `c0p1:${up.root_site_id}`, ...live });
  } catch (e) {
    return storageErr(e);
  }
}

/**
 * DELETE /api/v1/storage/uploads/<id> `{records}`: delete a finished upload.
 * `records` is one tombstone per object (an empty version signed with the
 * object's own key: deleteSealed in @profullstack/c0mpute-sealed builds them
 * from the keys uploadSealed returns with keepDeleteKeys). c0mpute.com holds
 * no such key: it checks the upload is this account's and, for an OAuth key,
 * that this app made it, then hands the tombstones to the ingest gateway,
 * which checks each signature and gossips it. Holders drop the ciphertext.
 * 200 `{status: "deleted", deleted_at, objects: [{site_id, holders_before,
 * tombstone_holders}]}`; 502 `partial` when the gateway refused some (send
 * again); GET follows the holders as they catch up.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await storageUser(req);
  if (!user) return storageUnauthorized();
  if (!storageRate(user.id).ok) return storageJson({ error: { code: "rate_limited", message: "slow down" } }, 429);
  const { id } = await params;
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  try {
    const store = storageStore();
    const up = await store.upload(user.id, id);
    if (!up) return storageJson({ error: { code: "not_found", message: "no such upload on this account" } }, 404);
    if (!mayDelete(up, { token_kind: user.token_kind, app: appName(user) })) {
      return storageJson({ error: { code: "forbidden", message: "only the app that made this upload, or the account owner, can delete it" } }, 403);
    }
    const records = deleteRecords(up, body.records);
    const objects = await deleteAtGateway(storageIngestUrl(), records);
    const ok = objects.every((o) => o.status === "deleted");
    const deleted_at = ok ? await store.markDeleted(user.id, up.id) : up.deleted_at;
    return storageJson(
      { upload_id: up.id, ref: up.root_site_id ? `c0p1:${up.root_site_id}` : null, status: ok ? "deleted" : "partial", deleted_at, objects },
      ok ? 200 : 502,
    );
  } catch (e) {
    return storageErr(e);
  }
}

export const OPTIONS = preflight;
