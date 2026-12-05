import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { GithubAppConfig } from "../env";
import {
	clearInstallationTokenCache,
	getInstallationToken,
	getInstallationTokenForId,
	getRepositoryInstallationTokenForId,
	getRepositoryPublicationTokenForId,
} from "./app-auth";

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

afterEach(() => {
	globalThis.fetch = originalFetch;
	globalThis.setTimeout = originalSetTimeout;
	globalThis.clearTimeout = originalClearTimeout;
	clearInstallationTokenCache();
});

describe("GitHub repository installation token permissions", () => {
	test("both installation-wide read paths explicitly exclude publication writes", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			org: "acme",
		};
		const requests: unknown[] = [];
		globalThis.fetch = (async (input, init) => {
			if (String(input).endsWith("/app/installations")) {
				return Response.json([{ id: 123, account: { login: "acme" } }]);
			}
			requests.push(init?.body ? JSON.parse(String(init.body)) : null);
			return Response.json({ token: "fixture-token", expires_at: "2099-01-01T00:00:00.000Z" });
		}) as typeof fetch;
		await getInstallationToken(config);
		await getInstallationTokenForId(123, config);
		expect(requests).toEqual([0, 1].map(() => ({ permissions: {
			contents: "read", issues: "read", metadata: "read", pull_requests: "read",
		} })));
	});

	test("caches read and publication credentials separately with least privilege", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			org: null,
		};
		const requests: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (_input, init) => {
			requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Response.json({
				token: `installation-token-${requests.length}`,
				expires_at: "2099-01-01T00:00:00.000Z",
			});
		}) as typeof fetch;

		const read = await getRepositoryInstallationTokenForId(
			"acme/widget",
			123,
			config,
		);
		const cachedRead = await getRepositoryInstallationTokenForId(
			"acme/widget",
			123,
			config,
		);
		const publication = await getRepositoryPublicationTokenForId(
			"acme/widget",
			123,
			config,
		);

		expect(read.token).toBe("installation-token-1");
		expect(cachedRead.token).toBe(read.token);
		expect(publication.token).toBe("installation-token-2");
		expect(requests).toEqual([
			{
				repositories: ["widget"],
				permissions: { contents: "read", metadata: "read" },
			},
			{
				repositories: ["widget"],
				permissions: {
					contents: "write",
					metadata: "read",
					pull_requests: "write",
				},
			},
		]);
	});
});

describe("GitHub App token mint refusals", () => {
	test("the fetch deadline covers a token response body that stalls", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			org: null,
		};
		const fetchTimer: { callback: (() => void) | null } = { callback: null };
		const fetchTimerId = 616;
		globalThis.setTimeout = ((
			handler: string | ((...args: unknown[]) => void),
			timeout?: number,
			...args: unknown[]
		) => {
			if (timeout === 8_000) {
				fetchTimer.callback = () => {
					if (typeof handler === "function") handler(...args);
				};
				return fetchTimerId as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(handler as never, timeout, ...args);
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => {
			if (timer === fetchTimerId) {
				fetchTimer.callback = null;
				return;
			}
			originalClearTimeout(timer as never);
		}) as typeof clearTimeout;

		let headersArrived!: () => void;
		const responseStarted = new Promise<void>((resolve) => {
			headersArrived = resolve;
		});
		globalThis.fetch = (async (_input, init) => {
			const response = new Response(
				new ReadableStream({
					start(controller) {
						init?.signal?.addEventListener("abort", () => {
							controller.error(new Error("token response body aborted"));
						});
					},
				}),
				{ headers: { "content-type": "application/json" } },
			);
			headersArrived();
			return response;
		}) as typeof fetch;

		const token = getInstallationTokenForId(123, config);
		await responseStarted;
		await Promise.resolve();
		fetchTimer.callback?.();
		const result = Promise.race([
			token,
			new Promise<never>((_, reject) => {
				originalSetTimeout(() => reject(new Error("token mint was still pending")), 50);
			}),
		]);
		await expect(result).rejects.toThrow("token response body aborted");
	});

	test("a 422 on a publication mint names the permissions the App lacks", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			org: null,
		};
		globalThis.fetch = (async (_input, _init) =>
			Response.json({ message: "Validation Failed" }, { status: 422 })) as typeof fetch;

		await expect(getRepositoryPublicationTokenForId("acme/widget", 123, config)).rejects.toThrow(
			/HTTP 422 \(Validation Failed\); this usually means the App or its installation lacks one of the requested permissions \(contents:write, metadata:read, pull_requests:write\)/,
		);
	});

	test("a 422 publication mint keeps its status when the response body errors", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			org: null,
		};
		globalThis.fetch = (async (_input, _init) =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"message":'));
					},
					pull(controller) {
						controller.error(new Error("token refusal body failed"));
					},
				}),
				{ status: 422, headers: { "content-type": "application/json" } },
			)) as typeof fetch;

		await expect(getRepositoryPublicationTokenForId("acme/widget", 123, config)).rejects.toThrow(
			/HTTP 422; this usually means the App or its installation lacks one of the requested permissions \(contents:write, metadata:read, pull_requests:write\)/,
		);
	});

	test("other refusals keep the bare status", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
		const config: GithubAppConfig = {
			appId: "4689651",
			privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
			org: null,
		};
		globalThis.fetch = (async (_input, _init) => new Response("nope", { status: 401 })) as typeof fetch;

		await expect(getRepositoryInstallationTokenForId("acme/widget", 123, config)).rejects.toThrow(
			/HTTP 401$/,
		);
	});
});
