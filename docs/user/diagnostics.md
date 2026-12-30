# Maintenance, power, and diagnostics

Control how aggressively Workmoor runs background checks, keep your computer awake while agents work, inspect server health, and analyze local trace files.

## Background activity and power

Configure under **Settings → Maintenance** (per environment):

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn is running, or while a pull request watch waits on running checks to resume its thread.
- **Provider update checks**: Enables checking for newer provider CLIs and updated model catalogs.

## Diagnostics view

Open **Settings → Maintenance → Diagnostics** (select an environment) to inspect:

- Live server logs and recent failures
- Trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)

## Inspect local trace files (`t6 trace`)

Summarize latency, rates, interrupts, and failures from the server's rotated trace files directly from the host terminal:

```sh
t6 trace summary                    # Top 25 busiest spans
t6 trace summary --since 30m        # Spans ended in the last 30 minutes
t6 trace summary --since 2h --limit 50
```

Pass `--base-dir <path>` (or set `T6CODE_HOME`) for a non-default data directory.
