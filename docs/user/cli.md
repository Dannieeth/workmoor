# CLI reference (`t6`)

The server package installs both `workmoor` and `t6` for the same CLI. The desktop app installs `t6`, so the examples below work with either installation.

The `t6` command runs the Workmoor server and manages threads, workflows, and diagnostics. Run `t6 --help` or `t6 <command> --help` for full flags.

## Running

| Command                  | Description                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `t6 [path]` / `t6 start` | Start a foreground server and open the web app (optionally in a project directory). |
| `t6 app [path]`          | Open a directory as a project/thread in the running desktop app.                    |
| `t6 serve`               | Start the server without opening a browser.                                         |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `t6 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t6-thread). |
| `t6 project`  | Manage projects on the host (e.g. `t6 project add <path> --track <folder>`).                                                                                                                                                                     |
| `t6 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                           |

## Auth, themes, and policy

| Command     | Description                                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t6 auth`   | Manage pairing codes and sessions for browsers on this computer (`pairing create`, `session`).                                                          |
| `t6 theme`  | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                     |
| `t6 policy` | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`). |

## Diagnostics and maintenance

| Command            | Description                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `t6 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `t6 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `t6 browser open`  | Open a URL in the thread's built-in browser or the default browser; Linux terminals use it as `BROWSER`.   |
| `t6 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
