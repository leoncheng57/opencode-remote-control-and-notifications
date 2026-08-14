# Self-hosted ntfy server (PILOT)

A self-hosted [ntfy](https://ntfy.sh) push notification server running in Docker
on this Mac, reachable **only over the tailnet** (bound to the Tailscale IP
`100.78.52.59`, never `0.0.0.0`). The tailnet-only bind is the security
boundary — the same model as the oc-remote web UI.

This is a **pilot**. The live notification pipeline still uses ntfy.sh;
switching over is a human decision (see [Switchover](#switchover-procedure--do-not-execute)).

## Files

| File                 | Purpose                                                        |
| -------------------- | -------------------------------------------------------------- |
| `docker-compose.yml` | Container definition, tailnet-only port bind, healthcheck      |
| `server.yml`         | ntfy configuration (base-url, iOS upstream poke, cache, metrics) |
| `data/`              | Runtime message cache (gitignored)                             |

## Start / stop

```sh
cd selfhost
docker compose up -d      # start (pulls image on first run)
docker compose ps         # status + health
docker compose logs -f    # follow logs
docker compose down       # stop (message cache in ./data survives)
```

Docker Desktop must be running (`open -a Docker` if not).

## Verification transcript (real outputs, 2026-08-14)

Healthcheck:

```console
$ curl -s http://100.78.52.59:8093/v1/health
{"healthy":true}
```

Publish a message:

```console
$ curl -d "selfhost pilot test" http://100.78.52.59:8093/pilot-test
{"id":"8Q7QZMvmS6Yj","time":1786741796,"expires":1787346596,"event":"message","topic":"pilot-test","message":"selfhost pilot test"}
```

Subscribe/poll shows the message:

```console
$ curl -s "http://100.78.52.59:8093/pilot-test/json?poll=1"
{"id":"8Q7QZMvmS6Yj","time":1786741796,"expires":1787346596,"event":"message","topic":"pilot-test","message":"selfhost pilot test"}
```

Prometheus metrics counter:

```console
$ curl -s http://100.78.52.59:8093/metrics | grep ntfy_messages_published
# HELP ntfy_messages_published_failure 
# TYPE ntfy_messages_published_failure counter
ntfy_messages_published_failure 0
# HELP ntfy_messages_published_success 
# TYPE ntfy_messages_published_success counter
ntfy_messages_published_success 1
```

Container health:

```console
$ docker ps --filter name=selfhost-ntfy --format '{{.Names}} {{.Status}} {{.Ports}}'
selfhost-ntfy Up 7 seconds (healthy) 100.78.52.59:8093->80/tcp
```

## iPhone setup

1. Make sure **Tailscale is connected on the phone** (the server is only
   reachable inside the tailnet).
2. In the ntfy iOS app: **Settings → Default Server** and enter **exactly**:

   ```
   http://100.78.52.59:8093
   ```

   This string must match `base-url` in `server.yml` character-for-character
   (scheme, IP, port — no trailing slash).
3. Subscribe to a topic (e.g. `pilot-test`).
4. Test from the Mac:

   ```sh
   curl -d "hello phone" http://100.78.52.59:8093/pilot-test
   ```

### iOS caveats

- **Placeholder notifications:** if the phone cannot reach the server (e.g.
  Tailscale off), notifications show a generic **"New message"** placeholder —
  the app is woken via APNs but cannot fetch the actual content from the
  server.
- **Upstream poke:** `upstream-base-url: https://ntfy.sh` is **required** for
  instant iOS delivery. For every message published locally, the server sends a
  **content-free poke** through ntfy.sh → APNs to wake the app; the app then
  fetches the real message from this server over the tailnet. This means
  **ntfy.sh stays in the delivery loop for timing only — message content
  never leaves the tailnet** (only a message ID is sent upstream).

## Hardening (not enabled for the pilot)

The tailnet bind is the current security boundary; auth is OFF. A ready-to-use
hardening block (auth-file, `auth-default-access: deny-all`, and the
user/access/token creation commands) is included, commented out, at the bottom
of [`server.yml`](server.yml).

## Switchover procedure — DO NOT EXECUTE

Switching the live notification pipeline to this server is a **human
decision**. When (and only when) that decision is made:

```sh
# DO NOT EXECUTE — documented for the future switchover only
export OPENCODE_NTFY_SERVER=http://100.78.52.59:8093
# and switch to a NEW topic (do not reuse the live phone topic),
# then subscribe to that new topic in the iPhone app.
```

Until then, do not change `OPENCODE_NTFY_SERVER`, `config.env`, `plugins/`,
`bin/oc-remote`, or the live phone topic.
