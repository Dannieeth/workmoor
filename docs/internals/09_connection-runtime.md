# Connection runtime

web and desktop share one connection owner per environment in `packages/client-runtime`. Platform code supplies storage, credentials, network signals, and lifecycle events; React views consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient failures use jittered, capped exponential backoff that resets only after a connection stays up; offline and auth failures wait for an explicit wakeup.
- A better route connects beside the live session, which ends only once the new one is ready.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket leaves unanswered probe the established session rather than blindly reconnecting (OS offline reports are often wrong, especially for loopback). Only a failed probe replaces the socket, with one exception: a socket that died during suspension can give no close event. A successful probe keeps the existing subscriptions because the socket has delivered all earlier updates. Desktop uses Electron's resume event because the window can stay visible across sleep. Ordinary visibility changes still give a busy host time to answer.
- Android stops JS timers while the app is in the background (iOS runs them only during its short background grace). Pings, debounces, and periodic checks go quiet there, so anything that must reach a host as the app backgrounds is sent from the AppState event, not behind a timer.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by environment. An involuntary disconnect keeps the registration and cached projections; explicit removal closes the scope and clears credentials, caches, and drafts.
- The catalog records each removal so a removed environment is not saved again; registering it by hand or the sign-out cleanup forgets the record.

## HTTP authorization vs. socket lifetime

RPC sockets authenticate at upgrade, while HTTP requests pull current credentials from the [authorization service](../../packages/client-runtime/src/authorization/service.ts). Never tear down a healthy socket because an HTTP refresh failed—renewal failure belongs to the HTTP operation. Live sockets whose access token nears expiry renew in place on the same session so open conversations are not interrupted. Session listings retain unrevoked connected sessions after credential expiry so active connections stay manageable without extending the credential's lifetime.

## SSH machines

The desktop main process ([`DesktopSshMachines`](../../apps/desktop/src/ssh/DesktopSshMachines.ts)) owns the forward, its reconnects and the session on the other machine. The renderer registers each machine as a bearer connection.

- **An offline machine stays registered.** Removing a platform registration also clears the environment's cache and drafts, so the list the renderer reads must never leave out a saved machine, and a failed read must keep the last list.
- **A loopback URL is not a local server.** A machine's URL is this computer's end of the forward. Code that asks whether a server shares this disk or browser checks `sshMachineAddress` before the hostname.

## Projects on several devices

[`ProjectDeviceService`](../../apps/server/src/project/ProjectDeviceService.ts) runs on the home device and [`DeviceWorkerHost`](../../apps/server/src/project/DeviceWorkerHost.ts) on the others. Every server has both.

- **Only the home device connects.** The desktop app can reach a machine that cannot reach it back, so a device never opens a connection home. What it has to say waits in `project_device_outbox` until the home device has read and acknowledged it.
- **Links are memory only.** The desktop main process owns the forwards and their tokens, and sends the whole list to its own server ([`DesktopDeviceLinks`](../../apps/desktop/src/ssh/DesktopDeviceLinks.ts)). It repeats the list because a restarted server has forgotten it. A server that no desktop app runs has no links.
- **Delivery is at least once, waking is once.** The home device tells the coordinator first and acknowledges after. The command id comes from the message or run it reports, so a repeat after a lost connection changes nothing.
- **A worker belongs to two databases.** Its thread is on its device. `project_device_workers` on the home device keeps what is needed while that device is offline, and the worker's last known state. A thread id alone does not find such a worker: carry the environment id with it.
- **Git goes straight over SSH**, not through the servers, with hooks off on both ends. A fetched branch lands in `refs/remotes/t6-device-<id>/`, never in a local branch.
- **Devices change a project's group key.** Linked projects share `device:<home environment>:<home project>`, whatever the grouping settings say. Look a saved key up with `findProjectGroup`, which also finds the project before and after it has devices.

## Transport health and data freshness are separate

- An open socket does not mean the environment is usable. The RPC session waits for initial server configuration, and shell and thread subscriptions maintain their own sync state. Never label a failed subscription "reconnecting" when the transport is healthy.
- Cached projections stay readable offline, but must never imply a live connection or overwrite newer live data on reconnect.
- **Shell snapshots are intentionally partial.** Servers omit idle subagent children and older settled threads on demand; left-out rows load via thread-family, shelf, and search queries. A missing shell row therefore never proves a thread is deleted—code that deletes data or worktrees on absence must verify with the family or server first. Clients commit a cursor after each delta, so the shell stream sends a live child row only after every row its walk to a listed ancestor meets. Each row keeps its own event's sequence. When the stream cannot show that the client holds a chain (a dormant chain wakes, or a resumed stream has not sent it), it sends an authoritative snapshot in place of the child. A resumed stream trusts only the root.

## Machines that are often offline

- A server measures its own uptime and sets [`alwaysOn`](../../packages/contracts/src/environment.ts) on its descriptor. `false` marks a machine that is often offline, such as a laptop. Clients read it from the cached server configuration, because the answer matters most while the machine does not answer.
- Treat an absent value as always on. Blocked connections (sign-in, version), a device that is offline itself, and environments the user opened stay as they are.
- Automatic update downloads do the opposite with an absent value: they run only on `true`, because a wrong guess spends a traveler's data.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must not advance the cursor past applied data, and an old scope must not overwrite a newer scope's cache.
- A replay cursor is a sequence number plus the `eventLogId` it came with. A database restored from a backup hands out the same numbers again, so a number alone can name a history the server no longer has. Keep, save and send the two together; the server answers a pair it does not hold with a snapshot.
- Loading a thread nobody is reading must not subscribe to it. The server counts each thread subscriber as a viewer and keeps that thread's provider session loaded for it, so a background load fetches the bounded snapshot over HTTP ([`saveLatestPage`](../../packages/client-runtime/src/state/environmentThreads.ts)).
- A background load writes the saved copy and nothing else. It never installs its page in memory and skips a thread that has a reader or a resume snapshot: that state, not the saved copy, seeds the next open, and a reader saves it without a sequence check when it leaves, so a page the store refused could be written over a newer copy. The store replaces only an absent or older copy, checked at the write, because another tab can save in between.
- Attachment bytes travel on their own HTTP request, so a running upload must outlive a lost socket: on a link that drops often, an upload that starts over each time never finishes. Only its start needs the connection.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays mutations—retry and idempotency belong to each operation.
