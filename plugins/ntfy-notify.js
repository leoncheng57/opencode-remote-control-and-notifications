// ntfy-notify plugin for OpenCode
// https://github.com/leoncheng57/opencode-remote-control-and-notifications
//
// Publishes push notifications to an ntfy topic when:
//  - a session becomes idle (agent finished its turn) — includes session
//    title, turn duration, and a snippet of the agent's final message
//  - the agent requests a permission — includes what it wants to run
//  - the agent asks a question (question tool) — includes the question text
//
// Subagent sessions (Task tool children, created with a parentID) are NOT the
// user's turn boundary: their idle/question events fire mid-turn while the
// parent is still working, which used to spam the feed with "Finished:
// ... (@explore subagent)" pings. Idle and question notifications are therefore
// suppressed for child sessions. Permission requests still notify regardless —
// a subagent's approval prompt blocks on the user just like a parent's.
//
// Every title is prefixed with a truncated repo name ("[helix-hub-ai...]") so
// the feed says at a glance which project a notification came from. The name is
// derived from the git remote, not the directory, because worktree and scratch
// directory names routinely disagree with the repo they belong to.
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
// Mute: ~/.config/opencode/ntfy-mute is checked at SEND TIME on every
// notification so toggles apply instantly across all running processes.
//  - file absent            -> send normally
//  - file present, empty    -> muted indefinitely
//  - first line = epoch sec -> muted until that time (stale file is deleted)
//
// Send log: every notification attempt appends one JSON line to
// ~/.config/opencode/ntfy-log.jsonl:
//   {"ts":"<ISO8601>","type":"idle|permission|question","title":"...","status":"sent|muted|failed"}
// This schema is a contract with `oc-remote notif` history — do not change it.
//
// IMPORTANT: no "install once" guard. `opencode web` creates one plugin
// instance per project directory, each with its own event bus, so hooks must
// register for every instance. Shared state lives on globalThis instead.

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

const STATE_KEY = Symbol.for("opencode.ntfy.notify.state.v2");
const IDLE_DEBOUNCE_MS = 30_000;
const MAX_TRACKED = 200;
const SNIPPET_LEN = 300;
const REPO_LABEL_BUDGET = 12; // chars of repo name kept in the title prefix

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
  sessionParent: new Map(), //  sessionID -> parentID | null (null = known root)
});
// Older plugin instances in the same process may have created the state object
// before this field existed; patch it in so all instances share one map.
state.sessionParent ||= new Map();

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

function resolveWebUrl() {
  const configured = (process.env.OC_WEB_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");
  try {
    const file = path.join(os.homedir(), ".config", "opencode", "oc-web-url");
    const persisted = fs.readFileSync(file, "utf8").trim();
    if (persisted) return persisted.replace(/\/+$/, "");
  } catch (_) {}
  return "";
}

function sessionLink(sessionId) {
  const base = resolveWebUrl();
  if (!base || !sessionId) return null;
  // Deployed web app route: /server/<b64url(server url)>/session/<id>
  return `${base}/server/${base64url(base)}/session/${sessionId}`;
}

function normalizeRemoteUrl(remote) {
  if (!remote) return null;
  let url = remote.trim();
  if (!url) return null;
  const wasSsh = /^(?:ssh|git):\/\//.test(url) || (!url.includes("://") && url.includes("@"));
  // scp-like syntax: git@github.com:user/repo.git
  const scp = url.match(/^(?:[\w.-]+@)([\w.-]+):(.+)$/);
  if (scp && !url.includes("://")) {
    url = `https://${scp[1]}/${scp[2]}`;
  }
  // ssh:// and git:// protocols → https://
  url = url.replace(/^(?:ssh|git)?:\/\/(?:[\w.-]+@)?/, "https://");
  if (!/^https?:\/\//.test(url)) return null;
  try {
    const parsed = new URL(url);
    parsed.username = ""; // never leak embedded credentials
    parsed.password = "";
    if (wasSsh) parsed.port = ""; // an SSH port is not the web port
    parsed.pathname = parsed.pathname.replace(/\.git\/?$/, "");
    return parsed.toString().replace(/\/+$/, "");
  } catch (_) {
    return null;
  }
}

function repoLink(directory) {
  if (!directory) return null;
  try {
    const remote = execFileSync("git", ["-C", directory, "remote", "get-url", "origin"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return normalizeRemoteUrl(remote);
  } catch (_) {
    return null; // not a git repo, no remote, or git unavailable
  }
}

// Directory names are a poor signal for "which repo is this?": opencode
// worktrees get codenames (shiny-wolf), cmux scratch dirs get generated names
// (leoncheng-dev-cmux-166), and checkouts get renamed by hand. The git remote
// is the only reliable identity, so derive the label from the URL repoLink()
// already resolved rather than from basename(cwd).
const GENERIC_REPO_SEGMENTS = new Set(["main", "master", "app", "web", "core", "src", "monorepo"]);

function repoNameFromUrl(url) {
  if (!url) return null;
  let segments;
  try {
    segments = new URL(url).pathname.split("/").filter(Boolean);
  } catch (_) {
    return null;
  }
  if (!segments.length) return null;
  const last = segments[segments.length - 1].replace(/\.git$/, "");
  if (!last) return null;
  // "deepl/frontend/main" -> "frontend/main": the leaf alone says nothing.
  if (GENERIC_REPO_SEGMENTS.has(last.toLowerCase()) && segments.length > 1) {
    return `${segments[segments.length - 2]}/${last}`;
  }
  return last;
}

function truncateRepo(name, budget = REPO_LABEL_BUDGET) {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  // Truncating only pays off once it saves more than the "..." it costs.
  if (trimmed.length <= budget + 3) return trimmed;
  const head = trimmed.slice(0, budget);
  const isSep = (c) => c === "-" || c === "." || c === "/";
  // If the budget lands exactly on a separator, head is already a whole set of
  // segments ("helix-hub-ai" of "helix-hub-ai-tooling-hub") — keep all of it.
  if (isSep(trimmed[budget])) return `${head}...`;
  const boundary = Math.max(head.lastIndexOf("-"), head.lastIndexOf("."), head.lastIndexOf("/"));
  const cut = boundary > 0 ? head.slice(0, boundary) : head;
  return `${cut}...`;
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

function configDir() {
  return path.join(os.homedir(), ".config", "opencode");
}

// Mute is re-read on every send: a cheap fs read that lets `oc-remote notif
// mute/unmute` take effect instantly in every running OpenCode process.
function isMuted() {
  const file = path.join(configDir(), "ntfy-mute");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (_) {
    return false; // absent -> not muted
  }
  const firstLine = raw.split("\n", 1)[0].trim();
  if (!firstLine) return true; // present and empty -> muted indefinitely
  const until = Number.parseInt(firstLine, 10);
  // A present-but-unparseable file still signals "the user asked for quiet".
  if (!Number.isFinite(until)) return true;
  if (Date.now() < until * 1000) return true;
  try {
    fs.unlinkSync(file); // expired -> unmuted; clean up the stale file
  } catch (_) {}
  return false;
}

// Append-only send log. Must never throw or block a send: any fs error is
// swallowed so a broken log can't take notifications down with it.
// Schema contract with `oc-remote notif`: {ts, type, title, status} exactly.
function logAttempt(type, title, status) {
  try {
    const dir = configDir();
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      type,
      title: String(title), // full untruncated title, not the ASCII header
      status,
    });
    fs.appendFileSync(path.join(dir, "ntfy-log.jsonl"), `${line}\n`);
  } catch (_) {}
}

function publish(topic, { type, title, body, priority = "default", tags = "", click = null, actions = [] }) {
  if (isMuted()) {
    logAttempt(type, title, "muted");
    return;
  }
  const headers = {
    Title: asciiHeader(title),
    Priority: priority,
    Markdown: "yes",
  };
  const tagList = tags ? tags.split(",").filter(Boolean) : [];
  if (click) tagList.push("point_up_2"); // pointer emoji marks tappable notifications
  if (tagList.length) headers.Tags = tagList.join(",");
  if (click) headers.Click = click;
  const buttons = (actions || [])
    .filter((a) => a && a.label && a.url)
    .slice(0, 3) // ntfy allows at most three action buttons
    // Labels must stay comma/semicolon-free: they delimit ntfy Actions fields.
    .map((a) => `view, ${asciiHeader(a.label).replaceAll(",", "").replaceAll(";", "")}, ${a.url}`);
  if (buttons.length) headers.Actions = buttons.join("; ");
  fetch(`${serverBase()}/${topic}`, { method: "POST", headers, body })
    .then((res) => logAttempt(type, title, res && res.ok === false ? "failed" : "sent"))
    .catch(() => logAttempt(type, title, "failed"));
}

function contextLine(project, extra = null) {
  return extra ? `\`${project}\` · ${extra}` : `\`${project}\``;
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
    // Remember parentage: subagent sessions carry parentID, roots do not.
    // Storing null for roots marks them as "known root" so the send-time
    // check can skip the SDK fallback lookup.
    if (info.id) {
      state.sessionParent.set(info.id, info.parentID || null);
      prune(state.sessionParent);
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

  const directory = (ctx && ctx.directory) || process.cwd();
  const repoUrl = repoLink(directory); // resolved once per plugin instance
  const repoName = repoNameFromUrl(repoUrl);
  // The body always names something; the directory is a fine last resort there.
  const project = repoName || path.basename(directory);
  // The title prefix, however, is deliberately repo-only. Labelling a non-repo
  // directory would read as a repo name that does not exist ("[bsjl]" for $HOME),
  // so an absent prefix is the honest signal for "not in a git repo".
  const repoLabel = repoName ? truncateRepo(repoName) : null;

  // Repo-scoped notifications lead with the repo so the feed is scannable.
  function withRepo(title) {
    return repoLabel ? `[${repoLabel}] ${title}` : title;
  }

  // Subagent detection. Parentage usually comes from the session.created/
  // updated events tracked above (subagents are created mid-turn, so a live
  // plugin always sees them). The SDK lookup only covers sessions born before
  // this process started. Unknown + no client resolves to "root": failing open
  // risks one stray ping, failing closed risks silently losing every idle
  // notification, and the latter defeats the plugin's purpose.
  const client = ctx && ctx.client;
  async function isChildSession(sessionId) {
    if (!sessionId) return false;
    if (state.sessionParent.has(sessionId)) {
      return state.sessionParent.get(sessionId) != null;
    }
    try {
      const res = await client.session.get({ path: { id: sessionId } });
      const info = (res && res.data) || res || {};
      const parent = info.parentID || null;
      state.sessionParent.set(sessionId, parent);
      prune(state.sessionParent);
      return parent != null;
    } catch (_) {
      return false;
    }
  }

  function buildActions(sessionUrl, sessionLabel) {
    const actions = [];
    if (sessionUrl) actions.push({ label: sessionLabel, url: sessionUrl });
    if (repoUrl) actions.push({ label: "Open repo", url: repoUrl });
    return actions;
  }

  async function notifyIdle(sessionId) {
    if (await isChildSession(sessionId)) return; // subagent turn, parent still busy
    const key = sessionId || "unknown";
    const now = Date.now();
    if (now - (state.lastIdleNotify.get(key) || 0) < IDLE_DEBOUNCE_MS) return;
    state.lastIdleNotify.set(key, now);
    prune(state.lastIdleNotify);

    const title = state.sessionTitle.get(key);
    const duration = formatDuration(now - (state.turnStart.get(key) || 0));
    const text = snippet(state.lastAssistantText.get(key));
    const body = [
      text || "Agent finished its turn and is waiting for you.",
      contextLine(project, duration ? `worked ${duration}` : null),
    ].join("\n\n");

    const link = sessionLink(key);
    publish(topic, {
      type: "idle",
      title: withRepo(`Finished: ${title || "session"}`),
      body,
      priority: "default",
      tags: "white_check_mark",
      click: link,
      actions: buildActions(link, "Open session"),
    });
  }

  function notifyPermission(props) {
    // v1 nested the request under .permission/.info; v2 sends it flat and uses
    // .permission for the tool NAME (a string). Only unwrap actual objects,
    // otherwise `p` becomes the string "bash" and every field read is undefined.
    const container = (value) => (value && typeof value === "object" ? value : null);
    const p = container(props.permission) || container(props.info) || props || {};
    const id = p.id || props.id;
    if (id && state.notifiedPermissions.has(id)) return;
    if (id) {
      state.notifiedPermissions.add(id);
      if (state.notifiedPermissions.size > MAX_TRACKED) {
        state.notifiedPermissions.delete(state.notifiedPermissions.values().next().value);
      }
    }
    const sessionId = p.sessionID || props.sessionID;

    // opencode >= 1.18 (v2): { permission, patterns[] }. Older builds sent
    // { type, pattern, title }. Read v2 first, then fall back.
    const kind = snippet(p.permission) || snippet(p.type);
    // patterns[] covers most tools, but some permissions carry the useful
    // detail only in metadata (MCP resource reads use {server, uri};
    // external_directory uses {filepath, parentDir} — note lowercase "p").
    const md = (p.metadata && typeof p.metadata === "object" ? p.metadata : null) || {};
    const command =
      snippet(Array.isArray(p.patterns) ? p.patterns[0] : null) ||
      snippet(md.command) ||
      snippet(md.uri) ||
      snippet(md.filepath) ||
      snippet(p.pattern) || // v1
      snippet(p.title) || // v1
      snippet(md.description) ||
      snippet(md.server);
    const detail = command ? `\`\`\`\n${command}\n\`\`\`` : "Permission requested.";

    const link = sessionLink(sessionId);
    publish(topic, {
      type: "permission",
      title: withRepo(kind ? `Approval needed: ${kind}` : "Approval needed"),
      body: [detail, contextLine(project)].join("\n\n"),
      priority: "high",
      tags: "closed_lock_with_key",
      click: link,
      actions: buildActions(link, "Review request"),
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
    return options.length
      ? `${text}\n\n${options.map((o) => `- ${o}`).join("\n")}`
      : text;
  }

  return {
    event: async ({ event }) => {
      if (!event) return;
      trackEvent(event);
      const props = event.properties || {};
      switch (event.type) {
        case "session.idle":
          await notifyIdle(props.sessionID || props.sessionId);
          break;
        case "session.status":
          if (props.status && props.status.type === "idle") {
            await notifyIdle(props.sessionID || props.sessionId);
          }
          break;
        // opencode >= 1.18 renamed this event; keep the old name for older builds.
        case "permission.asked":
        case "permission.updated":
          notifyPermission(props);
          break;
        default:
          break;
      }
    },
    "tool.execute.before": async (input, output) => {
      if (!input || input.tool !== "question") return;
      // A subagent's question never reaches the user's prompt UI; pinging the
      // phone for it would just be noise.
      if (await isChildSession(input.sessionID)) return;
      const args = (output && output.args) || input.args;
      const link = sessionLink(input.sessionID);
      publish(topic, {
        type: "question",
        title: withRepo("Input needed"),
        body: [
          extractQuestion(args) || "The agent is asking for your input.",
          contextLine(project),
        ].join("\n\n"),
        priority: "high",
        tags: "question",
        click: link,
        actions: buildActions(link, "Answer in OpenCode"),
      });
    },
  };
};

export { NtfyNotify };
export default NtfyNotify;
