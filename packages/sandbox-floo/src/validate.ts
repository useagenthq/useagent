import {
  type SandboxCredentialCode,
  SandboxCredentialError,
  sandboxCredentialStatus,
} from "@useagent/sandbox-contract";
import { FLOO_API_URL, type FlooFetch } from "./provider";

function codeForStatus(status: number): SandboxCredentialCode {
  if (status === 401) return "authentication_failed";
  if (status === 402 || status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  return "provider_unavailable";
}

const fail = (code: SandboxCredentialCode): SandboxCredentialError =>
  new SandboxCredentialError(code, sandboxCredentialStatus(code));

/** Validate a deployment key and optional snapshot image without creating a sandbox. */
export async function validateFlooConnection(
  input: { readonly apiKey: string; readonly snapshotName?: string },
  deps: { readonly fetchImpl?: FlooFetch; readonly apiUrl?: string } = {},
): Promise<void> {
  const fetchImpl: FlooFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const apiUrl = (deps.apiUrl ?? FLOO_API_URL).replace(/\/+$/, "");
  const call = async (path: string, snapshotLookup = false): Promise<void> => {
    let response: Response;
    try {
      response = await fetchImpl(`${apiUrl}/v1${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${input.apiKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw fail("provider_unavailable");
    }
    await response.arrayBuffer().catch(() => undefined);
    if (response.ok) return;
    if (snapshotLookup && response.status === 404) throw fail("snapshot_not_found");
    throw fail(codeForStatus(response.status));
  };

  await call("/me");
  const snapshot = input.snapshotName?.trim();
  if (snapshot) await call(`/images/${encodeURIComponent(snapshot)}`, true);
}
