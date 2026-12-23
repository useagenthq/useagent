# @useagent/sandbox-floo

Floo behind the `SandboxProvider` contract. The package talks to Floo's REST
API directly and exports `flooPlugin` for the control-plane registry.

Floo keeps files and environment in a persistent workspace while micro-VMs
attach to run commands. Preview tunnels are private and must be declared when
the sandbox is created, so `FLOO_PREVIEW_PORTS` accepts up to eight comma
separated ports. `FLOO_SNAPSHOT` is a snapshot image id.

The deployment-wide provider uses `FLOO_API_KEY`. Personal Floo connections in
Settings are not part of this package registration.
