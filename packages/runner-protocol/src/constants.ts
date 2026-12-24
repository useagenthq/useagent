/** Close codes the plane sends to end a runner link. The runner does not retry after the first two. */
export const CLOSE_TOKEN_REJECTED = 4401;
export const CLOSE_RUNNER_TOO_OLD = 4426;
/** Local runners are switched off, no native image is configured, or the runner's owner is not in the workspace now; the runner keeps its token and retries with backoff. */
export const CLOSE_NOT_CONFIGURED = 1013;

/** Default time allowed for a command when the caller does not set one. */
export const DEFAULT_COMMAND_SECONDS = 600;
