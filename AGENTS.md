# Workmoor

A local app for running coding agents. One server on this computer, used through the desktop app or a browser on the same computer.

Upstream T3 Code's accounts, analytics, crash and usage reporting, update feeds, relays, tunnels and requests to the project's own servers were removed on purpose. Do not bring them back. Features this project adds itself may connect the user's own machines, over SSH only: every server still listens on loopback, and nothing goes through a third-party service.

Domain terms (environment, project, thread, turn, provider, checkpoint): [00_glossary.md](docs/internals/00_glossary.md).

## Compatibility

Workmoor uses the desktop ID `com.workmoor.desktop`. Keep `@t6tools/*`, `t6_*` MCP tools, `T6CODE_*`, the `T6` workflow global, `t6code:` URLs, and `~/.t6` stable. Existing local and SSH installations share these conventions, including `userdata/statev2.sqlite` and `userdata/server-runtime.json`. Keep legacy Electron profile names, CLI ownership markers and the managed policy domain readable across upgrades.

## Ways to cause harm

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Kill only a PID you captured at spawn, or the owner of your port after confirming its working directory is your worktree.
2. **Writing to the live install.** `~/.t6/userdata` is the real database, in use while you work. Reading or copying from it is fine. Never start a dev server against it, open it read-write, or clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`.

## Before calling a change done

- **Entry points.** Chat view, Settings, command palette, and keybindings.
- **Clients.** Web and the desktop shell (Electron IPC).
- **Shared logic.** Non-rendering logic goes in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even "not supported here".
- **Agents.** Capabilities a user triggers are service methods reachable by MCP tools and scheduled tasks.
- **Contracts.** Wire changes go in `packages/contracts`.
- **Reverse states.** Every way in needs a way out and a way to see it.
- **Languages.** Translate user-facing copy in `apps/{web,desktop}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`). See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Fix guidance the change makes wrong.

## Development and checks

See [00_development.md](docs/operations/00_development.md) for setup, ports and seeding.

- Start dev servers from your own shell so they exit with your session.
- Iterate with `vp test run <files>` and `vp run check <paths>`. Plain `vp lint` and `vp check` fail with an unknown `effecttsgo` plugin: only this script loads the Effect build of Oxlint.
- Keep a new test only when it clears the bar in [15_testing.md](docs/internals/15_testing.md).
- Give user-visible changes one pass in a real client. Use the free `Replay (dev)` provider unless the change depends on a real one.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state.
- `packages/provider-*` - provider adapters.
- `.repos/` - vendored read-only references. Never edit or import from them.

Read the matching doc before changing code in that area: [architecture](docs/internals/01_architecture.md), [Effect services](docs/internals/02_effect-services.md), [providers](docs/internals/03_providers.md), [auth](docs/internals/04_environment-auth.md), [connection runtime](docs/internals/09_connection-runtime.md), [web UI](docs/internals/10_web-ui.md), [i18n](docs/internals/14_i18n.md), [testing](docs/internals/15_testing.md), [scripts](docs/internals/17_scripts.md).

## Documentation

- `docs/internals/` is for decisions, constraints that span components, and traps that are hard to find in the source. Do not narrate code.
- `docs/user/` helps users do tasks, without implementation details.
- `docs/operations/` holds setup and debugging runbooks.

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (the server stays authoritative).
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers.
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show.
- React effects are only for synchronizing with external systems. Any remaining effect states its reason via `// oxlint-disable-next-line t6code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations.
