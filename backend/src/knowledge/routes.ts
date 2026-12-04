import { createHash } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { isUuid } from "../util/uuid";
import { uuidParam } from "../util/uuid-param";
import { multipartFileName } from "../uploads/validate";
import { embeddingsEnabled, embeddingsUnavailableReason, embedOne } from "./embed";
import {
  DocumentExtractionError,
  extractDocumentText,
  KNOWLEDGE_UPLOAD_MAX_BYTES,
  type ExtractedDocument,
} from "./extract-text";
import { ingestOne, IngestValidationError } from "./ingest";
import {
  encodeDocumentPageCursor,
  encodeRecordPageCursor,
  encodeRevisionPageCursor,
  parseDocumentPageCursor,
  parseRecordPageCursor,
  parseRevisionPageCursor,
} from "./list-cursor";
import {
  deleteRecord,
  listRecordPage,
  searchRecords,
  setPinned,
  type KnowledgeRow,
} from "./store";
import {
  addRevision,
  archiveDocument,
  createDocument,
  getDocument,
  listDocumentPage,
  listRevisionPage,
  publishDocument,
  type DocStatus,
} from "./wiki";

/**
 * Knowledge API — mounted at /api/knowledge by the backend entrypoint.
 * Distillation-driven ingest + hybrid (tsvector + pgvector) search, org-scoped.
 * Tenancy is server-resolved by `orgScope` (session → active org, or the dev
 * fallback in dev mode) — callers can NEVER select an org via header or body.
 */
export const knowledgeRoutes = new Hono<AppEnv>();

knowledgeRoutes.use("*", orgScope);

const UPLOAD_FORM_OVERHEAD = 64 * 1024;
const uploadTooLarge = `Files larger than ${KNOWLEDGE_UPLOAD_MAX_BYTES / (1024 * 1024)} MB cannot be added`;
const knowledgeUploadBodyLimit = bodyLimit({
  maxSize: KNOWLEDGE_UPLOAD_MAX_BYTES + UPLOAD_FORM_OVERHEAD,
  onError: (c) => c.json({ error: "file_too_large", message: uploadTooLarge }, 413),
});

/** A list's `?limit=` as a number, or undefined to take the list's default.
 *  Each list clamps it to its own range. */
function queryLimit(raw: string | undefined): number | undefined {
  const limit = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(limit) ? limit : undefined;
}

/** Shape a stored row for the read API (flattens the useful distilled meta). */
function toApi(row: KnowledgeRow) {
  const m = row.meta ?? {};
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    refs: row.refs,
    pinned: row.pinned,
    worth_saving: row.worth_saving,
    visibility: row.visibility,
    connector_instance_id: row.connector_instance_id,
    external_id: row.external_id,
    source_type: m.source_type ?? null,
    source_url: m.source_url ?? null,
    domain: m.domain ?? null,
    summary: m.summary ?? null,
    question: m.question ?? null,
    status: m.status ?? null,
    confidence: m.confidence ?? null,
    entities: m.entities ?? [],
    verbatim_signals: m.verbatim_signals ?? [],
    grounding: m.grounding ?? null,
    stub: m.stub ?? false,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// POST /api/knowledge/ingest — the upstream ingestion contract.
knowledgeRoutes.post("/ingest", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  try {
    // Tenancy is server-resolved: the upstream contract (meta + text) is honored,
    // but org/user come ONLY from the request context, never the caller's body.
    const result = await ingestOne({
      meta: body.meta,
      text: body.text,
      org_id: c.get("orgId"),
      user_id: c.get("userId"),
    });
    return c.json(result);
  } catch (e) {
    if (e instanceof IngestValidationError) return c.json({ error: e.message }, 400);
    console.error("[knowledge] ingest error:", (e as Error).message);
    return c.json({ error: "ingest failed", detail: (e as Error).message }, 500);
  }
});

// POST /api/knowledge/upload (multipart: file, optional folder) — a document
// upload. The file's text is extracted here (md/txt as-is, pdf through the
// text extractor) and then goes through the SAME ingest contract as a pasted
// note, so distillation, dedupe and search treat both alike. The content hash
// is the external id: uploading the same file twice is a skip, not a duplicate.
knowledgeRoutes.post("/upload", knowledgeUploadBodyLimit, async (c) => {
  const declaredLength = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > KNOWLEDGE_UPLOAD_MAX_BYTES + UPLOAD_FORM_OVERHEAD) {
    return c.json({ error: "file_too_large", message: uploadTooLarge }, 413);
  }
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid_multipart", message: "Expected a multipart form with a file" }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "file_required", message: "Choose a file to add" }, 400);
  // An empty part arrives with no name (see multipartFileName), so it is
  // answered here with the extractor's own reason instead of by extension.
  if (file.size === 0) return c.json({ error: "empty_document", message: "This file is empty" }, 422);
  const name = multipartFileName(file);
  if (file.size > KNOWLEDGE_UPLOAD_MAX_BYTES) {
    return c.json({ error: "file_too_large", message: uploadTooLarge }, 413);
  }
  const folderField = form.get("folder");
  const domain = typeof folderField === "string" && folderField.trim() ? folderField.trim() : null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let extracted: ExtractedDocument;
  try {
    extracted = await extractDocumentText(name, bytes);
  } catch (e) {
    if (e instanceof DocumentExtractionError) {
      return c.json({ error: e.code, message: e.message }, e.code === "unsupported_type" ? 400 : 422);
    }
    throw e;
  }
  const title = name.replace(/\.[^.]+$/, "");
  try {
    const result = await ingestOne({
      meta: {
        source_type: "document",
        external_id: `upload:${createHash("sha256").update(bytes).digest("hex")}`,
        connector_instance_id: "upload:web",
        created_at: new Date().toISOString(),
        domain,
      },
      text: `${title}\n\n${extracted.text}`,
      org_id: c.get("orgId"),
      user_id: c.get("userId"),
    });
    return c.json({
      ...result,
      file: { name, bytes: file.size, pages: extracted.pages, chars: extracted.text.length },
    });
  } catch (e) {
    if (e instanceof IngestValidationError) return c.json({ error: e.message }, 400);
    console.error("[knowledge] upload ingest error:", (e as Error).message);
    return c.json({ error: "ingest failed", detail: (e as Error).message }, 500);
  }
});

// GET /api/knowledge — org records, pinned first, newest first; optional ?q= keyword filter.
// Pages: `limit` (1-500, default 200), and `next_cursor` sent back as `?cursor=`
// with the same `q` and `limit` for the next page.
knowledgeRoutes.get("/", async (c) => {
  const q = c.req.query("q");
  const limit = queryLimit(c.req.query("limit"));
  const rawCursor = c.req.query("cursor");
  const cursor = rawCursor === undefined ? null : parseRecordPageCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) return c.json({ error: "cursor is invalid" }, 400);
  try {
    const page = await listRecordPage({ orgId: c.get("orgId"), q, limit, cursor });
    // `embeddings` is the observed truth (key present AND the provider answered
    // last time); `search_note` explains a keyword-only state to the page.
    const unavailable = embeddingsUnavailableReason();
    return c.json({
      records: page.rows.map(toApi),
      has_more: page.nextCursor !== null,
      next_cursor: page.nextCursor ? encodeRecordPageCursor(page.nextCursor) : null,
      embeddings: unavailable === null,
      search_note: unavailable === null ? null : `Search is keyword-only: ${unavailable}.`,
    });
  } catch (e) {
    console.error("[knowledge] list error:", (e as Error).message);
    return c.json({ error: "list failed" }, 500);
  }
});

// POST /api/knowledge/search — hybrid retrieval → {results:[{rank,text,citation,id,kind,title}]}.
knowledgeRoutes.post("/search", async (c) => {
  let body: { query?: unknown; k?: unknown };
  try {
    body = (await c.req.json()) as { query?: unknown; k?: unknown };
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return c.json({ error: "`query` is required" }, 400);
  const k = typeof body.k === "number" && body.k > 0 ? Math.floor(body.k) : 8;

  try {
    // Bring our own query vector when embeddings are available; else keyword-only.
    let queryEmbedding: number[] | null = null;
    if (embeddingsEnabled()) {
      try {
        queryEmbedding = await embedOne(query);
      } catch (e) {
        console.warn("[knowledge] query embed failed, keyword-only:", (e as Error).message);
      }
    }
    const results = await searchRecords({ orgId: c.get("orgId"), query, k, queryEmbedding });
    return c.json({ results, mode: queryEmbedding ? "hybrid" : "keyword" });
  } catch (e) {
    console.error("[knowledge] search error:", (e as Error).message);
    return c.json({ error: "search failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Wiki-over-Knowledge documents (mem_op.md 0.3). Session/org-scoped (orgScope),
// for humans/editors. The Wiki page reads GET /documents?status=published; the
// agent reaches published content through knowledge_search (via knowledge_records),
// not these routes. Registered BEFORE /:id so the literal `documents` segment wins.
// ---------------------------------------------------------------------------

const DOC_STATUSES: DocStatus[] = ["draft", "published", "archived"];

// GET /api/knowledge/documents?status=published|draft|archived|all — default
// PUBLISHED (the Wiki view), newest update first. Each document carries an
// `excerpt` of the published (or latest) revision, not its content; read one
// document for that. Pages: `limit` (1-200, default 50), and `next_cursor`
// sent back as `?cursor=` with the same `status` and `limit` for the next page.
knowledgeRoutes.get("/documents", async (c) => {
  const raw = c.req.query("status");
  const status =
    raw === "all" ? undefined : DOC_STATUSES.includes(raw as DocStatus) ? (raw as DocStatus) : "published";
  const rawCursor = c.req.query("cursor");
  const cursor = rawCursor === undefined ? null : parseDocumentPageCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) return c.json({ error: "cursor is invalid" }, 400);
  try {
    const page = await listDocumentPage({
      orgId: c.get("orgId"),
      status,
      limit: queryLimit(c.req.query("limit")),
      cursor,
    });
    return c.json({
      documents: page.documents,
      has_more: page.nextCursor !== null,
      next_cursor: page.nextCursor ? encodeDocumentPageCursor(page.nextCursor) : null,
    });
  } catch (e) {
    console.error("[knowledge] documents list error:", (e as Error).message);
    return c.json({ error: "list failed" }, 500);
  }
});

// POST /api/knowledge/documents — create a DRAFT + first revision.
knowledgeRoutes.post("/documents", async (c) => {
  let body: { title?: unknown; content?: unknown; collection?: unknown; slug?: unknown; source?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const content = typeof body.content === "string" ? body.content : "";
  if (!title) return c.json({ error: "`title` is required" }, 400);
  if (!content.trim()) return c.json({ error: "`content` is required" }, 400);
  try {
    const document = await createDocument({
      orgId: c.get("orgId"),
      userId: c.get("userId"),
      title,
      content,
      collection: typeof body.collection === "string" ? body.collection : undefined,
      slug: typeof body.slug === "string" ? body.slug : null,
      source: typeof body.source === "string" ? body.source : null,
    });
    return c.json({ document });
  } catch (e) {
    console.error("[knowledge] document create error:", (e as Error).message);
    return c.json({ error: "create failed" }, 500);
  }
});

const documentId = uuidParam("id", { error: "document not found" });
const recordId = uuidParam("id", { error: "record not found" });

// GET /api/knowledge/documents/:id — one document with its content, and the
// first page of its revisions, newest first; `revisions_next_cursor` continues
// them on GET /documents/:id/revisions.
knowledgeRoutes.get("/documents/:id", documentId, async (c) => {
  try {
    const document = await getDocument(c.get("orgId"), c.req.param("id"));
    if (!document) return c.json({ error: "document not found" }, 404);
    const page = await listRevisionPage({ orgId: c.get("orgId"), documentId: document.id });
    return c.json({
      document,
      revisions: page.revisions,
      revisions_has_more: page.nextCursor !== null,
      revisions_next_cursor: page.nextCursor ? encodeRevisionPageCursor(page.nextCursor) : null,
    });
  } catch (e) {
    console.error("[knowledge] document get error:", (e as Error).message);
    return c.json({ error: "get failed" }, 500);
  }
});

// GET /api/knowledge/documents/:id/revisions — a document's revisions, newest
// first. Pages: `limit` (1-100, default 20), and `next_cursor` sent back as
// `?cursor=` with the same `limit` for the next page.
knowledgeRoutes.get("/documents/:id/revisions", documentId, async (c) => {
  const rawCursor = c.req.query("cursor");
  const cursor = rawCursor === undefined ? null : parseRevisionPageCursor(rawCursor);
  if (rawCursor !== undefined && !cursor) return c.json({ error: "cursor is invalid" }, 400);
  try {
    const document = await getDocument(c.get("orgId"), c.req.param("id"));
    if (!document) return c.json({ error: "document not found" }, 404);
    const page = await listRevisionPage({
      orgId: c.get("orgId"),
      documentId: document.id,
      limit: queryLimit(c.req.query("limit")),
      cursor,
    });
    return c.json({
      revisions: page.revisions,
      has_more: page.nextCursor !== null,
      next_cursor: page.nextCursor ? encodeRevisionPageCursor(page.nextCursor) : null,
    });
  } catch (e) {
    console.error("[knowledge] revisions list error:", (e as Error).message);
    return c.json({ error: "list failed" }, 500);
  }
});

// POST /api/knowledge/documents/:id/revisions — append an immutable revision.
knowledgeRoutes.post("/documents/:id/revisions", documentId, async (c) => {
  let body: { content?: unknown; source?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const content = typeof body.content === "string" ? body.content : "";
  if (!content.trim()) return c.json({ error: "`content` is required" }, 400);
  try {
    const rev = await addRevision(c.get("orgId"), c.req.param("id"), {
      content,
      source: typeof body.source === "string" ? body.source : null,
    });
    if (!rev) return c.json({ error: "document not found" }, 404);
    return c.json({ revisionId: rev.id });
  } catch (e) {
    console.error("[knowledge] add revision error:", (e as Error).message);
    return c.json({ error: "revision failed" }, 500);
  }
});

// POST /api/knowledge/documents/:id/publish — publish {revisionId?} → searchable.
knowledgeRoutes.post("/documents/:id/publish", documentId, async (c) => {
  let body: { revisionId?: unknown } = {};
  try {
    body = (await c.req.json().catch(() => ({}))) as typeof body;
  } catch {
    body = {};
  }
  if (typeof body.revisionId === "string" && !isUuid(body.revisionId)) {
    return c.json({ error: "document or revision not found" }, 404);
  }
  try {
    const document = await publishDocument(
      c.get("orgId"),
      c.req.param("id"),
      typeof body.revisionId === "string" ? body.revisionId : undefined,
    );
    if (!document) return c.json({ error: "document or revision not found" }, 404);
    return c.json({ document });
  } catch (e) {
    console.error("[knowledge] publish error:", (e as Error).message);
    return c.json({ error: "publish failed" }, 500);
  }
});

// POST /api/knowledge/documents/:id/archive — unpublish + drop from retrieval.
knowledgeRoutes.post("/documents/:id/archive", documentId, async (c) => {
  try {
    const document = await archiveDocument(c.get("orgId"), c.req.param("id"));
    if (!document) return c.json({ error: "document not found" }, 404);
    return c.json({ document });
  } catch (e) {
    console.error("[knowledge] archive error:", (e as Error).message);
    return c.json({ error: "archive failed" }, 500);
  }
});

// PATCH /api/knowledge/:id — pin / unpin.
knowledgeRoutes.patch("/:id", recordId, async (c) => {
  let body: { pinned?: unknown };
  try {
    body = (await c.req.json()) as { pinned?: unknown };
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (typeof body.pinned !== "boolean") return c.json({ error: "`pinned` (boolean) is required" }, 400);
  try {
    const row = await setPinned(c.get("orgId"), c.req.param("id"), body.pinned);
    if (!row) return c.json({ error: "record not found" }, 404);
    return c.json({ record: toApi(row) });
  } catch (e) {
    console.error("[knowledge] patch error:", (e as Error).message);
    return c.json({ error: "patch failed" }, 500);
  }
});

// DELETE /api/knowledge/:id
knowledgeRoutes.delete("/:id", recordId, async (c) => {
  try {
    const ok = await deleteRecord(c.get("orgId"), c.req.param("id"));
    if (!ok) return c.json({ error: "record not found" }, 404);
    return c.json({ deleted: true });
  } catch (e) {
    console.error("[knowledge] delete error:", (e as Error).message);
    return c.json({ error: "delete failed" }, 500);
  }
});

export default knowledgeRoutes;
