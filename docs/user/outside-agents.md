# Outside agents

Connect agents that run on this computer (such as Claude Code or Codex in your terminal, or any OAuth-capable MCP client) to Workmoor over MCP to read projects and threads, launch and message threads, and monitor events.

## Quick setup

The server listens on this computer only, so cloud assistants cannot reach it. Copy the endpoint with **Copy MCP URL** in Settings. Then:

- **Claude Code**:
  ```sh
  claude mcp add --transport http t6 <MCP URL>
  claude mcp login t6
  ```
- **Codex**:
  ```sh
  codex mcp add t6 --url <MCP URL>
  codex mcp login t6
  ```
- **Other OAuth MCP clients**: Add the URL as an HTTP MCP server with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page in an already-authorized browser, or with a one-time code from `t6 auth pairing create`.

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke them anytime in Settings.

## Available tools and limits

Tools that act as a running Workmoor thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t6_worktree_handoff`) only work for agents running **inside** Workmoor.

- Use `t6_thread_launch` + `t6_thread_wait` / `t6_thread_read` to run and follow work.
- If a launch reply is lost, call `t6_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t6_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t6_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, PR watch, and workflow events. For local webhook testing, set `T6CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t6 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t6 thread start . "Find why the tests are slow")
t6 thread send "$id" "Now fix it" --wait
t6 thread send "$id" "Start over: review the diff" --fresh
t6 thread show "$id"
t6 thread configure "$id" --provider codex --model gpt-5.5
t6 thread settle "$id"
t6 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t6 thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t6_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- To start a fresh provider session in the same thread, pass `--fresh` to `t6 thread send`. The composer's `/clear` does not work here: `t6 thread send` passes it to the provider as ordinary message text.
- `t6 thread list` shows a thread that asked a question as `needs input`. `t6 thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `t6 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t6 thread unsettle`.
- `t6 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web`. `mcp` covers sends from another thread, an outside agent, or a `t6 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender.
