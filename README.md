# opencode-remote-control-and-notifications

Drive [OpenCode](https://opencode.ai) agent sessions from your phone, from
anywhere, with push notifications when the agent finishes or needs you.

```
┌─────────┐   Tailscale (WireGuard)   ┌──────────────────────┐
│  phone   │ ────────────────────────▶ │  Mac: opencode web   │
│ browser  │   http://100.x.y.z:4096   │  (tailnet-only bind) │
└─────────┘                           └──────────┬───────────┘
     ▲                                            │ session idle /
     │  push notification (tap to open session)   │ needs approval /
     │                                            │ question
┌────┴────┐                            ┌──────────▼───────────┐
│ ntfy app │ ◀───────────────────────── │  ntfy-notify plugin  │
└─────────┘      https://ntfy.sh        └──────────────────────┘
```

Everything — code, credentials, transcripts — stays on your machine. There is
no vendor relay: Tailscale provides the transport, ntfy provides the pushes.

## Components

| Piece | Role |
|---|---|
| `bin/oc-remote` | Unified CLI for the web server, project links, and notifications |
| `plugins/ntfy-notify.js` | OpenCode plugin publishing rich ntfy notifications |
| `install.sh` | Idempotent setup (topic, symlink, config registration) |

## Setup

One-time prerequisites:

1. **Tailscale** on the Mac (`brew install --cask tailscale`, log in) and on
   your phone (same tailnet).
2. **ntfy** app on your phone ([iOS](https://apps.apple.com/us/app/ntfy/id1625396347) /
   [Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy)).

Then:

```bash
./install.sh
# subscribe to the printed topic in the ntfy app (server: ntfy.sh)
echo 'export PATH="<repo>/bin:$PATH"' >> ~/.zshrc   # installer prints exact line
```

## Daily use

```bash
oc-remote --help                         # list every command
oc-remote web                            # default root: ~/Documents/Projects
oc-remote web ~/some/other/root          # serve a different project root
OC_SERVE_DIR=~/x oc-remote web           # same, via env var
```

Serve-dir precedence: positional arg → `OC_SERVE_DIR` → `SERVE_DIR` in
`config.env` → `~/Documents/Projects`.

On the phone: open the URL/QR that `oc-remote web` prints (Tailscale must be
connected — Wi-Fi or cellular both work), or bookmark per-project links:

```bash
oc-remote link ~/Documents/Projects/helix-hub          # new-session project link
oc-remote link ~/Documents/Projects/helix-hub ses_xxx  # existing session link
oc-remote notify-test                                  # should buzz your phone
oc-remote topic                                        # print your ntfy topic name
oc-remote topic --url                                  # print the full ntfy.sh URL
oc-remote topic --qr                                   # ntfy-app subscribe QR
```

Keep `oc-remote web` running in a terminal or tmux; it must stay up (and the Mac
awake) for remote access.

## Notifications

The plugin publishes to your private topic on three triggers:

| Trigger | Priority | Content |
|---|---|---|
| Session idle (turn done) | default | ✅ `Finished: <session title>` — final-message snippet, then `project · worked <duration>` |
| Permission requested | high | 🔐 `Approval needed` — the command in a code block, then project |
| Question asked | high | ❓ `Input needed` — question text with options as a bullet list, then project |

Subagent (Task tool child) sessions never trigger idle or question
notifications — they finish mid-turn while the parent is still working, so
pinging for them is noise. Their permission requests still notify, because
those block on the user just like a parent's.

Bodies are sent as Markdown (rendered in the ntfy web app; shown as plain text
on phones). Tapping a notification opens the exact session in the web UI via
the ntfy `Click` action. `oc-remote web` saves its current tailnet URL to
`~/.config/opencode/oc-web-url`, allowing notifications from ordinary OpenCode
TUI processes to link to the running web UI too. Clickable notifications also
get a 👆 emoji tag and inline action buttons: one for the session
(`Open session` / `Review request` / `Answer in OpenCode`) and — when the
project has a Git `origin` remote (GitHub, GitLab, etc.) — an `Open repo`
button linking to the repository (SSH remotes are converted to HTTPS).

Knobs (env vars, read by the plugin):

- `OPENCODE_NTFY_TOPIC` — override the topic file
- `OPENCODE_NTFY_SERVER` — self-hosted ntfy instance
- `OPENCODE_NTFY_DISABLED=1` — kill switch

## Notifications control

`oc-remote notif` manages pushes without touching env vars or the plugin:

```bash
oc-remote notif off            # mute indefinitely
oc-remote notif off 2h30m      # mute with auto-expiry (30m, 1h, 2h30m, 1d, ...)
oc-remote notif on             # unmute
oc-remote notif status         # enabled/muted + expiry countdown, topic, server
oc-remote notif history        # recent pushes on the topic (ntfy caches ~12h)
oc-remote notif history -n 5   # limit rows (default 20, newest last)
oc-remote notif history --today  # per-type/per-status counts since midnight
oc-remote notif test           # test push (skipped with a notice while muted)
```

Details:

- **Muting** writes `~/.config/opencode/ntfy-mute`. Contract (shared with the
  plugin): file absent = enabled; present and empty = muted indefinitely;
  first line an integer epoch = muted until then (expired = enabled again).
  `notif test` honors the mute; the plugin is expected to as well.
- **History** polls `NTFY_SERVER/<topic>/json?poll=1` and renders local time,
  title, priority (only when not default), and tags. With `--today` it prefers
  the plugin's local log `~/.config/opencode/ntfy-log.jsonl`
  (`{"ts":...,"type":"idle|permission|question","title":...,"status":"sent|muted|failed"}`
  per line) and summarizes counts since local midnight, falling back to the
  topic poll if the log is missing.
- Every `history` run ends with your anonymous per-IP ntfy quota
  (`v1/account`): messages used / daily limit / remaining, and the time until
  the reset at midnight UTC.
- `oc-remote notify-test` remains as an alias for `oc-remote notif test`.

## Security model

- **The web server has no password.** That is deliberate and safe *only*
  because `oc-remote web` binds exclusively to the Tailscale interface: nothing on
  the LAN or internet can reach it, and tailnet traffic is WireGuard-encrypted
  end to end. `oc-remote web` refuses to start if Tailscale is down rather than fall
  back to a broader bind. Never re-bind to `0.0.0.0` without setting
  `OPENCODE_SERVER_PASSWORD`.
- **The ntfy topic name is a password.** Anyone who knows it can read your
  notifications (session titles, message snippets) and send you fakes. It is
  generated with a random suffix, stored chmod-600, and gitignored. Rotate it
  by deleting `~/.config/opencode/ntfy-topic` and re-running `install.sh`.
- Notification bodies may contain fragments of agent output. If that is too
  much exposure for public ntfy.sh, point `NTFY_SERVER` at a self-hosted
  instance inside the tailnet.

## Upstream bugs & workarounds (remove when fixed)

1. **Web UI "Add project" shows "No folders found"** — the folder picker is
   hard-rooted at `$HOME`, whose file index effectively never finishes
   building. `oc-remote web` works around it by exporting
   `OPENCODE_TEST_HOME=<serve dir>` (gate: `PROJECT_HOME_OVERRIDE` in
   `config.env`). Side-effects while enabled: `~/.claude` skill discovery
   looks under the fake home; `~` in path displays refers to the serve dir.
   Track: [#41155](https://github.com/anomalyco/opencode/issues/41155),
   [#37611](https://github.com/anomalyco/opencode/issues/37611),
   [PR #41153](https://github.com/anomalyco/opencode/pull/41153).
2. **Homepage looks empty in a fresh browser** — the project/session rail is
   per-browser state; nothing appears until you add a project or open a deep
   link. Related: [#37606](https://github.com/anomalyco/opencode/issues/37606),
   [#40399](https://github.com/anomalyco/opencode/issues/40399).
3. **Plugin multi-instance gotcha** (already handled in `ntfy-notify.js`):
   `opencode web` creates one plugin instance *per project directory*, each
   with its own event bus. A process-wide "install once" guard silently
   disables notifications for every project except the first — do not add one.
   Shared state (debounce, message tracking) lives on `globalThis` instead.

## Troubleshooting

- **No notifications**: run `oc-remote notify-test` first. If that works,
  restart `oc-remote web` (plugins load at server start) and check the topic file exists.
- **Phone can't reach the URL**: check the Tailscale app is connected on the
  phone; `tailscale status` on the Mac; both devices in the same tailnet.
- **Folder picker empty**: confirm `PROJECT_HOME_OVERRIDE=1` in `config.env`
  and that you started the server via `oc-remote web`.
- **Idle push has no message snippet**: expected when a turn ends with only
  tool calls and no text output — the body falls back to the session title.
