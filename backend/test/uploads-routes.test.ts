import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { count, eq } from "drizzle-orm";
import { setArtifactStorageForTest } from "../src/artifacts/storage";
import { db } from "../src/db/client";
import { userUploads } from "../src/db/schema";
import {
  UploadScanError,
  UploadScannerUnavailableError,
  setUploadScannerForTest,
} from "../src/uploads/scan";
import { createOrgSession, fetchApi, json, type OrgSession, waitFor } from "./helpers";
import { InMemoryArtifactStorage } from "./in-memory-artifact-storage";

const storage = new InMemoryArtifactStorage();
const source = new TextEncoder().encode("quarter,revenue\nQ1,42\n");
let owner: OrgSession;
let outsider: OrgSession;

async function postUpload(session: OrgSession, name = "quarterly.csv"): Promise<{
  id: string;
  name: string;
  download_url: string;
}> {
  const form = new FormData();
  form.set("file", new File([source], name, { type: "text/plain" }));
  const response = await fetchApi("/api/uploads", {
    method: "POST",
    cookies: session.cookies,
    body: form,
  });
  expect(response.status).toBe(201);
  const payload = (await response.json()) as {
    upload: { id: string; name: string; download_url: string };
  };
  return payload.upload;
}

async function uploadRows(session: OrgSession): Promise<number> {
  const [row] = await db
    .select({ rows: count() })
    .from(userUploads)
    .where(eq(userUploads.orgId, session.orgId));
  return row?.rows ?? 0;
}

beforeAll(async () => {
  owner = await createOrgSession("upload-owner");
  outsider = await createOrgSession("upload-outsider");
  setArtifactStorageForTest(storage);
});

afterAll(() => {
  setArtifactStorageForTest(null);
});

describe("user upload API", () => {
  test("reports an unavailable required scanner as a service problem", async () => {
    const previousCommand = process.env.UPLOAD_SCAN_COMMAND;
    const previousRequired = process.env.UPLOAD_SCAN_REQUIRED;
    delete process.env.UPLOAD_SCAN_COMMAND;
    process.env.UPLOAD_SCAN_REQUIRED = "true";
    setUploadScannerForTest(null);
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "upload_scanner_unavailable",
        message:
          "File uploads are turned off because no upload scanner is set up. A server admin needs to set UPLOAD_SCAN_COMMAND.",
      });
    } finally {
      if (previousCommand === undefined) delete process.env.UPLOAD_SCAN_COMMAND;
      else process.env.UPLOAD_SCAN_COMMAND = previousCommand;
      if (previousRequired === undefined) delete process.env.UPLOAD_SCAN_REQUIRED;
      else process.env.UPLOAD_SCAN_REQUIRED = previousRequired;
      setUploadScannerForTest(null);
    }
  });

  test("reports a scanner rejection as an unprocessable file", async () => {
    setUploadScannerForTest(async () => {
      throw new UploadScanError("scanner detail must stay private");
    });
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: "upload_scan_failed",
        message: "The upload scanner rejected this file.",
      });
    } finally {
      setUploadScannerForTest(null);
    }
  });

  test("reports a scanner stopped by a signal as a service problem", async () => {
    setUploadScannerForTest(async () => {
      throw new UploadScannerUnavailableError(
        "stopped",
        "upload scanner was stopped by signal SIGKILL",
      );
    });
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "upload_scanner_unavailable",
        message: "The upload scanner stopped before it finished. Try again later.",
      });
    } finally {
      setUploadScannerForTest(null);
    }
  });

  test("reports an invalid scanner timeout as a service problem", async () => {
    const previousCommand = process.env.UPLOAD_SCAN_COMMAND;
    const previousTimeout = process.env.UPLOAD_SCAN_TIMEOUT_MS;
    process.env.UPLOAD_SCAN_COMMAND = "true #";
    process.env.UPLOAD_SCAN_TIMEOUT_MS = "0";
    setUploadScannerForTest(null);
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "upload_scanner_unavailable",
        message:
          "File uploads are turned off because UPLOAD_SCAN_TIMEOUT_MS is not a whole number from 1 to 300000.",
      });
    } finally {
      if (previousCommand === undefined) delete process.env.UPLOAD_SCAN_COMMAND;
      else process.env.UPLOAD_SCAN_COMMAND = previousCommand;
      if (previousTimeout === undefined) delete process.env.UPLOAD_SCAN_TIMEOUT_MS;
      else process.env.UPLOAD_SCAN_TIMEOUT_MS = previousTimeout;
      setUploadScannerForTest(null);
    }
  });

  test("reports a scanner command that could not start as a service problem", async () => {
    const previousCommand = process.env.UPLOAD_SCAN_COMMAND;
    process.env.UPLOAD_SCAN_COMMAND =
      'echo "plain-secret-7f3a9c" >&2; exit 127 #';
    setUploadScannerForTest(null);
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(503);
      const error = (await response.json()) as { error: string; message: string };
      expect(error).toEqual({
        error: "upload_scanner_unavailable",
        message:
          "File uploads are turned off because the upload scanner in UPLOAD_SCAN_COMMAND could not be started.",
      });
      expect(error.message).not.toContain("plain-secret-7f3a9c");
      const loggedLine = errorLog.mock.calls
        .map((call) => call.map(String).join(" "))
        .find((line) => line.includes("upload scanner unavailable"));
      expect(loggedLine).toBeDefined();
      expect(loggedLine).not.toContain("plain-secret-7f3a9c");
    } finally {
      errorLog.mockRestore();
      if (previousCommand === undefined) delete process.env.UPLOAD_SCAN_COMMAND;
      else process.env.UPLOAD_SCAN_COMMAND = previousCommand;
      setUploadScannerForTest(null);
    }
  });

  test("reports a scanner timeout as a service problem", async () => {
    const previousCommand = process.env.UPLOAD_SCAN_COMMAND;
    const previousTimeout = process.env.UPLOAD_SCAN_TIMEOUT_MS;
    process.env.UPLOAD_SCAN_COMMAND = "sleep 5 #";
    process.env.UPLOAD_SCAN_TIMEOUT_MS = "50";
    setUploadScannerForTest(null);
    try {
      const form = new FormData();
      form.set("file", new File([source], "quarterly.csv", { type: "text/plain" }));
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "upload_scanner_unavailable",
        message: "The upload scanner did not answer in time. Try again later.",
      });
    } finally {
      if (previousCommand === undefined) delete process.env.UPLOAD_SCAN_COMMAND;
      else process.env.UPLOAD_SCAN_COMMAND = previousCommand;
      if (previousTimeout === undefined) delete process.env.UPLOAD_SCAN_TIMEOUT_MS;
      else process.env.UPLOAD_SCAN_TIMEOUT_MS = previousTimeout;
      setUploadScannerForTest(null);
    }
  });

  test("uploads exact bytes, isolates download, and atomically attaches once", async () => {
    const upload = await postUpload(owner);
    expect(upload.name).toBe("quarterly.csv");
    expect(upload.download_url).toBe(`/api/uploads/${upload.id}/content`);

    const content = await fetchApi(upload.download_url, { cookies: owner.cookies });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(content.headers.get("cache-control")).toBe("private, no-store");
    expect(content.headers.get("content-disposition")).toBe(
      `attachment; filename="quarterly.csv"; filename*=UTF-8''quarterly.csv`,
    );
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(source);

    const outside = await fetchApi(upload.download_url, { cookies: outsider.cookies });
    expect(outside.status).toBe(404);

    const accepted = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      body: { prompt: "summarize the attachment", attachments: [upload.id] },
    });
    expect(accepted.status).toBe(201);
    const [claimed] = await db
      .select({ runId: userUploads.runId })
      .from(userUploads)
      .where(eq(userUploads.id, upload.id));
    expect(claimed?.runId).toBe(accepted.body.id);

    await waitFor(async () => {
      const run = await json<{ status: string }>(`/api/runs/${accepted.body.id}`, {
        cookies: owner.cookies,
      });
      return run.body.status === "completed";
    });

    const reused = await json<{ error: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      body: { prompt: "reuse it", attachments: [upload.id] },
    });
    expect(reused.status).toBe(409);
    expect(reused.body.error).toBe("upload_unavailable");

    const removed = await fetchApi(`/api/uploads/${upload.id}`, {
      method: "DELETE",
      cookies: owner.cookies,
    });
    expect(removed.status).toBe(404);
  });

  test("downloads a UTF-8 file name with an encoded content disposition", async () => {
    const upload = await postUpload(owner, "résumé (v2).csv");

    const content = await fetchApi(upload.download_url, { cookies: owner.cookies });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-disposition")).toBe(
      `attachment; filename="r_sum_ (v2).csv"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28v2%29.csv`,
    );
  });

  test("rejects an upload owned by another tenant without creating a run", async () => {
    const upload = await postUpload(owner);
    const rejected = await json<{ error: string }>("/api/runs", {
      method: "POST",
      cookies: outsider.cookies,
      body: { prompt: "steal attachment", attachments: [upload.id] },
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error).toBe("upload_unavailable");
  });

  // Bun's multipart parser hands back a File with no name when the part is
  // empty or its filename is "" (#412); both must answer 400, never 500.
  test("refuses an empty or nameless file with its reason, storing nothing", async () => {
    const rowsBefore = await uploadRows(owner);
    const post = async (file: File) => {
      const form = new FormData();
      form.set("file", file);
      const response = await fetchApi("/api/uploads", {
        method: "POST",
        cookies: owner.cookies,
        body: form,
      });
      return { status: response.status, body: await response.json() };
    };

    expect(await post(new File([], "empty.txt", { type: "text/plain" }))).toEqual({
      status: 400,
      body: { error: "file is empty" },
    });
    expect(await post(new File(["quarter,revenue\n"], "", { type: "text/csv" }))).toEqual({
      status: 400,
      body: { error: "invalid file name" },
    });
    expect(await post(new File([], ""))).toEqual({
      status: 400,
      body: { error: "file is empty" },
    });
    expect(await uploadRows(owner)).toBe(rowsBefore);
  });

  test("hides an expired unclaimed upload from its owner", async () => {
    const upload = await postUpload(owner);
    await db
      .update(userUploads)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(userUploads.id, upload.id));

    const content = await fetchApi(upload.download_url, { cookies: owner.cookies });
    expect(content.status).toBe(404);
  });
});
