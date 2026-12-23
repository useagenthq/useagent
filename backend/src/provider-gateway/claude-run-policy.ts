// What every `--settings` file a Claude Code agent runs on carries, on the gateway and on a login
// from the user's machine alike, so that all its work belongs to the run that started it. This
// file's env outranks a project's own settings.

/** The tools Claude Code schedules its own later turns with, and RemoteTrigger, which runs cloud
 *  tasks on the signed-in account. The backend admits every run: a turn the scheduler starts is
 *  billed to whichever run is live on the thread, while that run's event log shows nothing. A bare
 *  tool name in deny takes the tool out of the agent's tool list. */
const SELF_SCHEDULING_TOOLS = ["CronCreate", "CronDelete", "CronList", "RemoteTrigger", "ScheduleWakeup"] as const;

export const CLAUDE_RUN_POLICY = {
  env: {
    // No scheduled job fires, not even one a resumed session restores.
    CLAUDE_CODE_DISABLE_CRON: "1",
    // A run ends with the engine's turn, and the turn Claude Code starts by itself when background
    // work finishes belongs to no run, so its answer reaches nobody. With this the model is offered
    // no background agent or command; agents started in one message still run side by side. Its
    // Monitor and Workflow tools still work in the background.
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    // A command past its timeout is then ended, not moved to the background, so the model may ask
    // for any timeout: the engine's own ceiling is 10 minutes, this is the longest a timer can wait.
    BASH_MAX_TIMEOUT_MS: String(2 ** 31 - 1),
  },
  permissions: { deny: SELF_SCHEDULING_TOOLS },
} as const;
