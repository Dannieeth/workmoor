# Other machines over SSH

Run agents on another machine of yours, such as a Mac mini, from the desktop app on this one. Its projects and threads appear in the same sidebar, labeled with the machine's name.

## Before you start

On the other machine:

1. Turn on SSH. On macOS, open **System Settings → General → Sharing** and turn on **Remote Login**.
2. Install Workmoor and keep it running, either the desktop app or `t6 serve`.
3. Sign in to the agents you want to use there. They run with that machine's accounts, files and tools.

Your SSH key must already let you sign in without a password prompt. A key with a passphrase works while it is loaded in `ssh-agent`.

## Add a machine

1. Open **Settings → Environments** and choose **Add machine**.
2. Enter its SSH address, such as `user@192.168.1.20`, or a host name from your `~/.ssh/config`. Add the key file if SSH does not pick it by itself.
3. On the first connection, compare the fingerprint with the machine's own before you trust it. On that machine, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.

Workmoor reconnects by itself after sleep, a network change or a restart. While a machine is offline, its row says why and your drafts are kept. **Reconnect** in the row's menu tries again right away.

## Use it in a project you already have

A project on this computer can start workers on the machine and take their commits back. See [One project on several devices](./project-settings.md#one-project-on-several-devices).

## Remove a machine

Choose **Remove machine…** in the row's menu. Threads and projects stay on that machine. This also signs this computer out there. If the machine is offline, that sign-in ends by itself within 7 days.

## Good to know

- The other machine's server still listens on its own loopback address only. Everything goes through SSH.
- Both machines need compatible Workmoor versions.
- Only the desktop app can add machines. A browser shows the server it was opened from.
