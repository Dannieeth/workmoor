# Install Workmoor

Install Workmoor on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Workmoor first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Build from source

This edition has no published downloads, installer script or npm package. Build it from the source folder with Node.js 26 and [Vite+](https://viteplus.dev) (`vp`):

```bash
vp i
vp run build:desktop        # web app, server and desktop app
node apps/server/dist/bin.mjs   # start the server and open the web app
vp run start:desktop        # or start the desktop app
```

For an installer, run `vp run dist:desktop:dmg` on macOS, `vp run dist:desktop:win` on Windows or `vp run dist:desktop:linux` on Linux. See the [development runbook](../operations/00_development.md).

The server listens on this computer only. To use it from another computer's desktop app, see [Other machines over SSH](./ssh-machines.md).

### The `t6` command

The desktop app bundles `t6` and sets it up on first launch (manage it under **Settings → About → t6 command**). From a source build, `node apps/server/dist/bin.mjs` is the same command. Run it with `--help` for all commands.

- **Open a folder in the running desktop app**: Run `t6 app` (or `t6 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Turn on a WSL distro in Settings to run agents and projects inside it (install provider CLIs inside that distro). Workmoor manages its own server runtime inside WSL and reaches it over `127.0.0.1`, so WSL's localhost forwarding must work.

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when Workmoor can't update that installation.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Workmoor's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T6CODE_CODEX_PROBE_TIMEOUT_MS=60000 T6CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t6 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T6CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T6CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T6CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T6CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T6CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T6CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T6CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T6CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T6CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T6CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Workmoor works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
