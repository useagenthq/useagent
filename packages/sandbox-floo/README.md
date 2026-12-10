# @useagent/sandbox-floo

Floo behind the `SandboxProvider` contract, as a provider plugin: `flooPlugin`
in `src/index.ts` is everything the control plane needs (config from env,
provider factory, credential validation, preview auth, runtime home).

Floo runs isolated sandboxes for agents: a sandbox's files live in a
workspace, a micro-VM attaches while a command runs, and the sandbox keeps
its files, env and id between machines. This package talks to the same
sandbox API the published Python SDK (`floo-sandbox` on PyPI) uses: one
HTTPS POST per call to `/v1/sandbox/<call>` on `https://api.getfloo.com`,
signed with a Floo API key, carrying the wire version in the
`Floo-Sandbox-Wire` header. There is no TypeScript SDK, so the wire client
lives here and nowhere else.

## Configuration

Select it with `SANDBOX_PROVIDER=floo` and set:

| Variable | Meaning |
|---|---|
| `FLOO_API_KEY` | Required. A Floo API key. An org key acts in its org. |
| `FLOO_ORG_ID` | Optional. The org a person's key acts in. |
| `FLOO_SNAPSHOT` | Optional. A Floo snapshot image id (`im-...`) new sandboxes start from. Empty means the default Debian image, which installs the runtime on first use. |
| `FLOO_SANDBOX_SIZE` | Optional. `small`, `medium` or `large` (default `large`: 4 vCPU, 4 GiB, the largest Floo sandbox). |
| `FLOO_SANDBOX_APP` | Optional. The Floo app sandboxes are created under (default `useagent`). |
| `FLOO_API_URL` | Optional. API base URL (default `https://api.getfloo.com`). |

## Limits that shape this provider

- Preview ports are declared when a sandbox is created, at most eight.
  This provider declares the ports UseAgent itself previews on plus the
  common development ports (3000, 5173, 8000, 8080); `getPreviewLink` for
  any other port fails with a clear error instead of a dead link.
- A template is a Floo snapshot image id, not a name. There is no
  named-template lifecycle, so `ensureTemplate` and `saveTemplate` are
  omitted and a create goes straight to the image id it was given.
- Session commands are tracked in this process (Floo runs each command as
  its own process). A server restart loses the session table, not the
  sandbox or its files.
- Labels are kept in the control plane (the contract's label store), and
  also set as Floo tags so `list` can find the sandbox again.
