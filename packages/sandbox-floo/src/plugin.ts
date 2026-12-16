import type { SandboxEnv, SandboxProviderPlugin, SandboxProviderPorts } from "@useagent/sandbox-contract";
import {
  FLOO_API_URL,
  FLOO_DEFAULT_PREVIEW_PORTS,
  FLOO_MAX_TUNNELS,
  FLOO_PREVIEW_DOMAIN,
  type FlooApiConfig,
  flooPreviewAuthHeaders,
  flooSandboxProvider,
} from "./provider";
import { validateFlooConnection } from "./validate";

function previewPorts(value: string | undefined): readonly number[] {
  if (!value?.trim()) return FLOO_DEFAULT_PREVIEW_PORTS;
  const ports = value.split(",").map((part) => Number(part.trim()));
  if (
    ports.length > FLOO_MAX_TUNNELS ||
    ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65_535) ||
    new Set(ports).size !== ports.length
  ) {
    throw new Error(`FLOO_PREVIEW_PORTS must contain at most ${FLOO_MAX_TUNNELS} unique ports from 1 to 65535`);
  }
  return ports;
}

export function flooApiConfig(apiKey: string, env: SandboxEnv): FlooApiConfig {
  return {
    apiKey,
    apiUrl: env.FLOO_API_URL?.trim().replace(/\/+$/, "") || FLOO_API_URL,
    previewPorts: previewPorts(env.FLOO_PREVIEW_PORTS),
  };
}

/** Everything the control plane needs to run work on Floo. */
export const flooPlugin: SandboxProviderPlugin<FlooApiConfig> = {
  kind: "floo",
  label: "Floo",
  credentialEnv: "FLOO_API_KEY",
  credentialRequired: true,
  templateEnv: "FLOO_SNAPSHOT",
  baseImageResources: { cpu: 4, memory: 4 },
  home: "/root",
  runsAsRoot: true,
  runtime: {
    home: "/root",
    workdir: "/root/work",
    bunExecutable: "/usr/local/bin/bun",
  },
  previewAuthHeaders: flooPreviewAuthHeaders,
  configFromEnv: flooApiConfig,
  template(env) {
    return env.FLOO_SNAPSHOT?.trim() ?? "";
  },
  createProvider(config, ports: SandboxProviderPorts = {}) {
    return flooSandboxProvider(config, ports);
  },
  validateCredential(input, ports = {}) {
    return validateFlooConnection(input, { fetchImpl: ports.fetchImpl });
  },
  previewHostProblem(url, env) {
    const domain = env.FLOO_PREVIEW_DOMAIN?.trim().toLowerCase() || FLOO_PREVIEW_DOMAIN;
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || (hostname !== domain && !hostname.endsWith(`.${domain}`))) {
      return "Codex exec-server preview is outside the Floo preview domain";
    }
    return null;
  },
};
