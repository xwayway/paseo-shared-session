# Shared Sessions

Shared Sessions keeps Codex conversations live across Paseo, Codex Desktop, and
the Codex CLI launcher. A thread created in one client can be viewed and
continued from another without exporting history or creating a separate copy.

Each client connects to a local broker, which coordinates access to the official
Codex shared daemon. The broker keeps one upstream Codex writer, gives every
client its own subscription, forwards events and input in both directions, and
releases the upstream thread after the last subscriber disconnects. Paseo mobile
continues to reach the host through the normal Paseo relay.

## Setup

The plugin requires Paseo 0.22.4 or later, an installed and signed-in Codex
Desktop or ChatGPT application, a discoverable official Codex CLI, and a
standalone Node.js executable for the Paseo launch bridge. The settings page can
store explicit Codex and Paseo CLI paths and can start the official Codex shared
daemon when it is not already running.

On macOS, the optional desktop integration installs a LaunchAgent for a broker
with a stable loopback endpoint. It also passes that endpoint to Codex Desktop
through the application's `CODEX_APP_SERVER_WS_URL` environment variable. The
integration can be removed independently of the plugin.

Paseo finds Codex only through its `PATH`. When no `codex` command is visible,
the plugin can offer to link the Codex CLI into a PATH directory used by Paseo.
The link is created only after selecting Enable, is recorded with a marker, and
is removed by Disconnect only when it still points to the recorded executable.
Existing user commands and links are never replaced.

The `paseo-shared-codex` terminal launcher is optional. It forwards arguments to
the official Codex CLI through the broker and does not replace the global
`codex` command. Non-interactive commands such as `codex exec` are not handled
as shared interactive sessions.

## Settings and behavior

- **Enabled** turns the plugin's Paseo launch integration on or off.
- **Import remote sessions** associates existing shared-daemon threads with
  Paseo agents by their native thread ID.
- **Start shared Codex daemon** allows the plugin to start the official daemon
  idempotently when a session needs it.
- **Scan interval** controls how often Paseo checks for new native threads.
- **Codex command** and **Paseo command** override automatic executable lookup.
- **Codex Desktop connection** asks before creating a CLI link, keeps an
  approved link, or disconnects a link previously created by the plugin.

The settings page also shows provider runtime status, connected clients, loaded
sessions, writer leases, and discovered Codex threads. Client and session lists
are paginated.

The broker listens only on `127.0.0.1` and protects its endpoint with a local
capability token. The plugin stores its endpoint in the current user's
application-support directory. It launches local Codex and Paseo processes and
modifies only the optional LaunchAgent, plugin-owned discovery link, and its own
settings. It does not keep a second conversation database. Prompts, tool
results, and other conversation content continue to be handled by Codex and the
configured Paseo host and provider.

## Limits

Codex is currently the only supported provider. Paseo relay access still
requires the Paseo host to be running. The plugin uses Codex Desktop's
environment entry point, shared daemon socket, app-server protocol, and the CLI
remote options, which are version-sensitive interfaces. Compatibility with a
new Codex release may require an update to the plugin.
