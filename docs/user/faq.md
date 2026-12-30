# FAQ

## Is Workmoor a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. Workmoor drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use Workmoor instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Local only**: No account, no analytics, no cloud relay.

## Can I use Workmoor with my Claude Code subscription?

Yes.

## How much does Workmoor cost?

Nothing. You pay your own model/agent providers.

## Can I modify or redistribute Workmoor?

Yes. The source code is under the [MIT License](../../LICENSE).

## Can I reach Workmoor from another device?

Not directly: the server listens on this computer only. The desktop app on another computer can reach it over SSH. See [Other machines over SSH](./ssh-machines.md).

## Will I get banned for using my subscription?

No. Workmoor stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

Workmoor intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), Workmoor can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does Workmoor support local models?

No. Workmoor focuses on frontier coding agents.

## Does Workmoor send data anywhere?

Workmoor has no servers, account, analytics or crash reporting. Code and prompts go directly from your machine to the provider you chose. Provider CLIs have their own telemetry settings.

Workmoor itself contacts other hosts only for features you use: provider install and update checks (npm, GitHub, the vendor), model price data for Usage (GitHub), Git hosts, theme search, speech models, MCP servers and pages you open.

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
