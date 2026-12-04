import { Hono } from "hono";
import type { AppEnv } from "../http";
import { artifactStorage } from "../artifacts/storage";
import { orgScope } from "../middleware/org";
import { contentDisposition } from "../util/content-disposition";
import { ingestUserUpload } from "./ingest";
import {
  deleteReadyUpload,
  getOrgRunUpload,
  getOwnedUpload,
  toUserUploadDescriptor,
} from "./repo";
import { UploadScanError, UploadScannerUnavailableError } from "./scan";
import { multipartFileName, validateUploadName } from "./validate";
import { isUuid } from "../util/uuid";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_UPLOADS_OVERHEAD = 1024 * 1024;

// Implementation moved to ./validate; re-exported here for backwards compatibility.
export { validateUploadName };

export const uploadRoutes = new Hono<AppEnv>();
uploadRoutes.use("*", orgScope);

uploadRoutes.post("/", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "authenticated user required" }, 401);
  const declaredLength = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES + MAX_UPLOADS_OVERHEAD) {
    return c.json({ error: "file exceeds 25 MB limit" }, 413);
  }

  let value: unknown;
  try {
    value = (await c.req.formData()).get("file");
  } catch {
    return c.json({ error: "invalid multipart form" }, 400);
  }
  if (!(value instanceof File)) return c.json({ error: "file is required" }, 400);
  // Size before name: an empty part arrives with no name (see multipartFileName).
  if (value.size <= 0) return c.json({ error: "file is empty" }, 400);
  const name = validateUploadName(multipartFileName(value));
  if (!name) return c.json({ error: "invalid file name" }, 400);
  if (value.size > MAX_UPLOAD_BYTES) return c.json({ error: "file exceeds 25 MB limit" }, 413);

  const bytes = new Uint8Array(await value.arrayBuffer());
  let row;
  try {
    row = await ingestUserUpload({
      orgId: c.get("orgId"),
      userId,
      name,
      suppliedContentType: value.type,
      bytes,
    });
  } catch (error) {
    if (error instanceof UploadScannerUnavailableError) {
      console.error(`[uploads] upload scanner unavailable: ${error.message}`);
      const message = {
        not_configured:
          "File uploads are turned off because no upload scanner is set up. A server admin needs to set UPLOAD_SCAN_COMMAND.",
        invalid_timeout:
          "File uploads are turned off because UPLOAD_SCAN_TIMEOUT_MS is not a whole number from 1 to 300000.",
        not_started:
          "File uploads are turned off because the upload scanner in UPLOAD_SCAN_COMMAND could not be started.",
        timed_out: "The upload scanner did not answer in time. Try again later.",
        stopped: "The upload scanner stopped before it finished. Try again later.",
      }[error.reason];
      return c.json({ error: error.code, message }, 503);
    }
    if (error instanceof UploadScanError) {
      return c.json(
        { error: error.code, message: "The upload scanner rejected this file." },
        422,
      );
    }
    throw error;
  }
  return c.json({ upload: toUserUploadDescriptor(row) }, 201);
});

uploadRoutes.delete("/:id", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "authenticated user required" }, 401);
  if (!isUuid(c.req.param("id"))) return c.json({ error: "not found" }, 404);
  const removed = await deleteReadyUpload(c.get("orgId"), userId, c.req.param("id"));
  return removed ? new Response(null, { status: 204 }) : c.json({ error: "not found" }, 404);
});

uploadRoutes.get("/:id/content", async (c) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "authenticated user required" }, 401);
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "not found" }, 404);
  const orgId = c.get("orgId");
  // A claimed (run-bound) upload is a durable part of the thread: any org member
  // viewing the conversation can fetch its bytes, org-scoped exactly like an
  // artifact. An UNCLAIMED draft stays private to the uploader (owner-scoped) and
  // is hidden once expired, so a not-yet-attached file never leaks across users.
  const row =
    (await getOrgRunUpload(orgId, id)) ?? (await getOwnedUpload(orgId, userId, id));
  if (!row) return c.json({ error: "not found" }, 404);
  if (!row.runId && row.expiresAt.getTime() <= Date.now()) {
    return c.json({ error: "not found" }, 404);
  }
  try {
    const bytes = await artifactStorage().read(row.storageKey);
    if (bytes.byteLength !== row.sizeBytes) throw new Error("upload size mismatch");
    return new Response(bytes, {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": contentDisposition(row.name),
        "content-length": String(row.sizeBytes),
        "content-type": row.contentType,
        "cross-origin-resource-policy": "same-origin",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return c.json({ error: "upload bytes unavailable" }, 410);
  }
});
