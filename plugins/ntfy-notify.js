// ntfy-notify plugin for OpenCode
// https://github.com/leoncheng57/opencode-remote-control-and-notifications
//
// Publishes push notifications to an ntfy topic when:
//  - a session becomes idle (agent finished its turn) — includes session
//    title, turn duration, and a snippet of the agent's final message
//  - the agent requests a permission — includes what it wants to run
//  - the agent asks a question (question tool) — includes the question text
//
// Notifications carry a Click action (tap to open the session in the web UI)
// when OC_WEB_URL is set — the `oc-remote web` launcher exports it automatically.
//
// Topic resolution order:
//  1. OPENCODE_NTFY_TOPIC env var
//  2. ~/.config/opencode/ntfy-topic file (single line)
// Server defaults to https://ntfy.sh, override with OPENCODE_NTFY_SERVER.
// Disable entirely with OPENCODE_NTFY_DISABLED=1.
//
// IMPORTANT: no "install once" guard. `opencode web` creates one plugin
// instance per project directory, each with its own event bus, so hooks must
// register for every instance. Shared state lives on globalThis instead.

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const STATE_KEY = Symbol.for("opencode.ntfy.notify.state.v2");
const IDLE_DEBOUNCE_MS = 30_000;
const MAX_TRACKED = 200;
const SNIPPET_LEN = 300;

// ---------------------------------------------------------------------------
// Shared, process-wide state (survives multiple plugin instances)
// ---------------------------------------------------------------------------

const state = (globalThis[STATE_KEY] ||= {
  lastIdleNotify: new Map(), // sessionID -> ts
  sessionTitle: new Map(), //   sessionID -> title
  lastAssistantText: new Map(), // sessionID -> text
  turnStart: new Map(), //      sessionID -> ts of last user message
  messageRoles: new Map(), //   messageID -> { sessionID, role }
  notifiedPermissions: new Set(), // permission IDs already notified
});

function prune(map) {
  while (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveTopic() {
  if (process.env.OPENCODE_NTFY_TOPIC) return process.env.OPENCODE_NTFY_TOPIC.trim();
  try {
    const file = path.join(os.homedir(), ".config", "opencode", "ntfy-topic");
    const topic = fs.readFileSync(file, "utf8").trim();
    if (topic) return topic;
  } catch (_) {}
  return null;
}

function serverBase() {
  return (process.env.OPENCODE_NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
}

function asciiHeader(value) {
  // HTTP headers must be ISO-8859-1; strip anything outside printable ASCII.
  return String(value)
    .replace(/[^\x20-\x7E]/g, "-")
    .replace(/-{2,}/g, "-")
    .slice(0, 120);
}

function base64url(value) {
  return Buffer.from(String(value), "utf8")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function sessionLink(sessionId) {
  const base = (process.env.OC_WEB_URL || "").replace(/\/+$/, "");
  if (!base || !sessionId) return null;
  // Deployed web app route: /server/<b64url(server url)>/session/<id>
  return `${base}/server/${base64url(base)}/session/${sessionId}`;
}

function normalizeText(value, max = 1000) {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized;
}

function snippet(value) {
  const text = normalizeText(value, SNIPPET_LEN);
  return text || null;
}

function formatDuration(ms) {
  if (!ms || ms < 1000) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function publish(topic, { title, body, priority = "default", tags = "", click = null }) {
  const headers = {
    Title: asciiHeader(title),
    Priority: priority,
  };
  if (tags) headers.Tags = tags;
  if (click) headers.Click = click;
  fetch(`${serverBase()}/${topic}`, { method: "POST", headers, body }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Event bookkeeping (mirrors the technique used by cmux-session.js)
// ---------------------------------------------------------------------------

function trackEvent(event) {
  const props = (event && event.properties) || {};

  if (event.type === "session.updated" || event.type === "session.created") {
    const info = props.info || {};
    if (info.id && info.title) {
      state.sessionTitle.set(info.id, info.title);
      prune(state.sessionTitle);
    }
    return;
  }

  if (event.type === "message.updated") {
    const info = props.info || props.message || {};
    const messageId = info.id || props.messageID;
    const sessionId = info.sessionID || props.sessionID;
    const role = info.role || props.role;
    if (messageId && sessionId && role) {
      state.messageRoles.set(messageId, { sessionId, role });
      prune(state.messageRoles);
      if (role === "user") {
        state.turnStart.set(sessionId, Date.now());
        prune(state.turnStart);
      }
    }
    return;
  }

  if (event.type === "message.part.updated") {
    const part = props.part || {};
    if (part.type !== "text" || !part.messageID) return;
    const meta = state.messageRoles.get(part.messageID);
    if (!meta || meta.role !== "assistant") return;
    const text = normalizeText(part.text || part.textDelta || part.content);
    if (!text) return;
    state.lastAssistantText.set(meta.sessionId, text);
    prune(state.lastAssistantText);
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

const NtfyNotify = async (ctx) => {
  if (process.env.OPENCODE_NTFY_DISABLED === "1") return {};
  const topic = resolveTopic();
  if (!topic) return {};

  const project = path.basename((ctx && ctx.directory) || process.cwd());

  function notifyIdle(sessionId) {
    const key = sessionId || "unknown";
    const now = Date.now();
    if (now - (state.lastIdleNotify.get(key) || 0) < IDLE_DEBOUNCE_MS) return;
    state.lastIdleNotify.set(key, now);
    prune(state.lastIdleNotify);

    const title = state.sessionTitle.get(key);
    const duration = formatDuration(now - (state.turnStart.get(key) || 0));
    const parts = [];
    const text = snippet(state.lastAssistantText.get(key));
    if (text) parts.push(text);
    if (duration) parts.push(`(worked ${duration})`);

    publish(topic, {
      title: `Done: ${title || "session"} [${project}]`,
      body: parts.join(" ") || "Agent finished its turn and is waiting for you.",
      priority: "default",
      tags: "hourglass_done",
      click: sessionLink(key),
    });
  }

  function notifyPermission(props) {
    const p = props.permission || props.info || props || {};
    const id = p.id || props.id;
    if (id && state.notifiedPermissions.has(id)) return;
    if (id) {
      state.notifiedPermissions.add(id);
      if (state.notifiedPermissions.size > MAX_TRACKED) {
        state.notifiedPermissions.delete(state.notifiedPermissions.values().next().value);
      }
    }
    const sessionId = p.sessionID || props.sessionID;
    const what =
      snippet(p.title) ||
      snippet(p.pattern) ||
      snippet(p.metadata && (p.metadata.command || p.metadata.description)) ||
      snippet(p.type) ||
      "Permission requested.";

    publish(topic, {
      title: `Approval needed [${project}]`,
      body: what,
      priority: "high",
      tags: "raised_hand",
      click: sessionLink(sessionId),
    });
  }

  function extractQuestion(args) {
    if (!args || typeof args !== "object") return null;
    const q = Array.isArray(args.questions) ? args.questions[0] : args;
    if (!q || typeof q !== "object") return null;
    const text = snippet(q.question || q.text || q.prompt);
    if (!text) return null;
    const options = Array.isArray(q.options)
      ? q.options
          .map((o) => (typeof o === "string" ? o : o && (o.label || o.name)))
          .filter(Boolean)
          .slice(0, 4)
      : [];
    return options.length ? `${text} — options: ${options.join(" / ")}` : text;
  }

  return {
    event: async ({ event }) => {
      if (!event) return;
      trackEvent(event);
      const props = event.properties || {};
      switch (event.type) {
        case "session.idle":
          notifyIdle(props.sessionID || props.sessionId);
          break;
        case "session.status":
          if (props.status && props.status.type === "idle") {
            notifyIdle(props.sessionID || props.sessionId);
          }
          break;
        case "permission.updated": {
          const p = props.permission || props.info || props;
          const completed = p && p.time && p.time.completed;
          if (!completed) notifyPermission(props);
          break;
        }
        default:
          break;
      }
    },
    "tool.execute.before": async (input, output) => {
      if (!input || input.tool !== "question") return;
      const args = (output && output.args) || input.args;
      publish(topic, {
        title: `Question [${project}]`,
        body: extractQuestion(args) || "The agent is asking for your input.",
        priority: "high",
        tags: "question",
        click: sessionLink(input.sessionID),
      });
    },
  };
};

export { NtfyNotify };
export default NtfyNotify;
