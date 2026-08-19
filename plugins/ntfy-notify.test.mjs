// Behavioural test for ntfy-notify.js. Stubs global fetch, drives synthetic
// OpenCode events through the plugin, and asserts the outgoing ntfy request.
// No network traffic: fetch never runs for real.
//
//   node plugins/ntfy-notify.test.mjs

import assert from "node:assert/strict";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

process.env.OPENCODE_NTFY_TOPIC = "test-topic";
process.env.OPENCODE_NTFY_SERVER = "https://ntfy.example";
process.env.OC_WEB_URL = "https://oc.example";
delete process.env.OPENCODE_NTFY_DISABLED;

// Redirect the home directory to a sandbox so the plugin's mute file and send
// log (~/.config/opencode/ntfy-mute, ntfy-log.jsonl) never touch the real one.
// os.homedir() reads $HOME on every call, so this applies to all sends below.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ntfy-home-"));
process.env.HOME = fakeHome;

const sent = [];
globalThis.fetch = async (url, init) => {
  sent.push({ url, headers: init.headers, body: init.body });
  return { ok: true };
};

const { default: NtfyNotify } = await import("./ntfy-notify.js");

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (err) {
    results.push([false, `${name}\n    ${err.message}`]);
  }
}

// --- fixtures -------------------------------------------------------------
// A throwaway git repo gives repoLink() a real remote to resolve, exercising
// the same code path production uses.
function makeRepo(remote) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntfy-test-"));
  execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", remote], { stdio: "ignore" });
  return dir;
}

const last = () => sent[sent.length - 1];
const title = () => last().headers.Title;
const reset = () => (sent.length = 0);

// --- mute + send-log fixtures ----------------------------------------------
const cfgDir = path.join(fakeHome, ".config", "opencode");
const muteFile = path.join(cfgDir, "ntfy-mute");
const logFile = path.join(cfgDir, "ntfy-log.jsonl");
const setMute = (content) => {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(muteFile, content);
};
const clearMute = () => fs.rmSync(muteFile, { force: true });
const resetLog = () => fs.rmSync(logFile, { force: true });
const readLog = () => {
  try {
    return fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (_) {
    return [];
  }
};
// "sent"/"failed" log lines are written after the fetch promise settles;
// yield the event loop so they land before assertions run.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// The plugin's shared state is captured in a module-level const at import time,
// so it cannot be reset from here — deleting the globalThis key does not rebind
// it. Permission IDs are deduped and idle notifications debounced per session
// for the whole process, so every scenario must use fresh IDs.
// The "u" keeps generated IDs from colliding with the literals used above.
let seq = 0;
const uid = (prefix) => `${prefix}-u${++seq}`;

// =========================================================================
// 1. permission.asked - the actual bug
// =========================================================================
{
  reset();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  await hooks.event({
    event: {
      type: "permission.asked",
      properties: {
        id: "perm-1",
        sessionID: "ses-1",
        permission: "bash",
        patterns: ["rm -rf build"],
        metadata: {},
        always: [],
      },
    },
  });

  check("permission.asked fires a notification", () => assert.equal(sent.length, 1));
  check("title carries repo prefix + permission kind", () =>
    assert.equal(title(), "[opencode...] Approval needed: bash"));
  check("priority is high", () => assert.equal(last().headers.Priority, "high"));
  check("body fences the command from patterns[]", () =>
    assert.match(last().body, /```\nrm -rf build\n```/));
  check("body keeps the untruncated repo name", () =>
    assert.match(last().body, /`opencode-remote-control-and-notifications`/));
  check("click deeplink points at the session", () =>
    assert.match(last().headers.Click, /\/session\/ses-1$/));

  // Duplicate delivery must not double-notify.
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: "perm-1", sessionID: "ses-1", permission: "bash", patterns: ["rm -rf build"] },
    },
  });
  check("repeat permission id is deduped", () => assert.equal(sent.length, 1));
}

// =========================================================================
// 2. legacy permission.updated - back-compat branch
// =========================================================================
{
  reset();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  await hooks.event({
    event: {
      type: "permission.updated",
      properties: {
        id: "perm-old",
        sessionID: "ses-2",
        type: "bash",
        pattern: "git push --force",
        title: "Run command",
        metadata: { command: "git push --force" },
        time: { created: Date.now() },
      },
    },
  });

  check("legacy permission.updated still notifies", () => assert.equal(sent.length, 1));
  check("legacy payload resolves kind from .type", () =>
    assert.equal(title(), "[opencode...] Approval needed: bash"));
  check("legacy payload resolves command", () =>
    assert.match(last().body, /```\ngit push --force\n```/));
}

// =========================================================================
// 3. Repo name derivation + truncation
// =========================================================================
{
  const cases = [
    ["git@github.com:leoncheng57/opencode-remote-control-and-notifications.git", "opencode..."],
    ["git@gitlab.com:deepl-org/deepl/clapi-track/helix-hub-ai-tooling-hub.git", "helix-hub-ai..."],
    ["git@github.com:leoncheng57/leoncheng57.github.io.git", "leoncheng57..."],
    ["git@git-ssh.deepl.dev:deepl/frontend/main.git", "frontend/main"], // generic leaf keeps parent
    ["git@git-ssh.deepl.dev:deepl/backend/deployment.git", "deployment"], // short enough, untouched
  ];

  for (const [remote, expected] of cases) {
    reset();
    const dir = makeRepo(remote);
    const hooks = await NtfyNotify({ directory: dir });
    await hooks.event({
      event: {
        type: "permission.asked",
        properties: { id: uid("perm"), sessionID: uid("ses"), permission: "read", patterns: ["a.txt"] },
      },
    });
    check(`prefix for ${remote.split(/[:/]/).pop()} -> [${expected}]`, () =>
      assert.equal(title(), `[${expected}] Approval needed: read`));
  }
}

// =========================================================================
// 4. No git remote -> no title prefix (a directory name is not a repo),
//    but the body still names the directory
// =========================================================================
{
  reset();
  // Short, fixed leaf name so the expected label is stable and readable
  // (a random mkdtemp suffix would push it past the truncation budget).
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ntfy-plain-")), "scratch");
  fs.mkdirSync(dir);
  const hooks = await NtfyNotify({ directory: dir });
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "webfetch", patterns: [] },
    },
  });

  check("non-repo dir still notifies", () => assert.equal(sent.length, 1));
  check("non-repo dir does not crash on missing remote", () =>
    assert.equal(last().headers.Priority, "high"));
  check("non-repo dir gets NO title prefix", () =>
    assert.equal(title(), "Approval needed: webfetch"));
  check("non-repo dir still names the directory in the body", () =>
    assert.match(last().body, new RegExp(`\`${path.basename(dir)}\``)));
  check("empty patterns degrades gracefully", () =>
    assert.match(last().body, /Permission requested\./));
}

// =========================================================================
// 4b. Permissions whose detail lives in metadata, not patterns[]
//     (real shapes lifted from the opencode binary)
// =========================================================================
{
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  const metaCases = [
    ["MCP resource read uses metadata.uri", { server: "notion", uri: "notion://page/abc" }, "notion://page/abc"],
    ["external_directory uses metadata.filepath", { parentDir: "/etc", filepath: "/etc/hosts" }, "/etc/hosts"],
    ["falls back to metadata.server when nothing else", { server: "grafana" }, "grafana"],
  ];

  for (const [name, metadata, expected] of metaCases) {
    reset();
    await hooks.event({
      event: {
        type: "permission.asked",
        properties: { id: uid("perm"), sessionID: uid("ses"), permission: "read", patterns: [], metadata, always: [] },
      },
    });
    check(name, () => assert.match(last().body, new RegExp(`\`\`\`\\n${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\`\`\``)));
  }
}

// =========================================================================
// 5. Idle + question notifications also carry the prefix
// =========================================================================
{
  reset();
  const dir = makeRepo("git@gitlab.com:deepl-org/deepl/clapi-track/helix-hub-ai-tooling-hub.git");
  const hooks = await NtfyNotify({ directory: dir });

  await hooks.event({
    event: { type: "session.updated", properties: { info: { id: "ses-9", title: "Fix the thing" } } },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-9" } } });

  check("idle notification fires", () => assert.equal(sent.length, 1));
  check("idle title carries prefix and session title", () =>
    assert.equal(title(), "[helix-hub-ai...] Finished: Fix the thing"));

  reset();
  await hooks["tool.execute.before"](
    { tool: "question", sessionID: "ses-9", callID: "c1" },
    { args: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] } },
  );

  check("question notification fires", () => assert.equal(sent.length, 1));
  check("question title carries prefix", () =>
    assert.equal(title(), "[helix-hub-ai...] Input needed"));
  check("question body includes options", () => assert.match(last().body, /- Yes/));
}

// =========================================================================
// 5b. Subagent (child) sessions: idle + question suppressed, permission kept
// =========================================================================
{
  reset();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  // Child session announced with parentID, exactly as the task tool creates it.
  await hooks.event({
    event: {
      type: "session.created",
      properties: {
        info: { id: "ses-child-1", parentID: "ses-root-1", title: "Explore repo (@explore subagent)" },
      },
    },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-child-1" } } });
  check("child session idle does NOT notify", () => assert.equal(sent.length, 0));

  await hooks.event({
    event: { type: "session.status", properties: { sessionID: "ses-child-1", status: { type: "idle" } } },
  });
  check("child session.status idle does NOT notify", () => assert.equal(sent.length, 0));

  await hooks["tool.execute.before"](
    { tool: "question", sessionID: "ses-child-1", callID: "c-child" },
    { args: { questions: [{ question: "Subagent asking?" }] } },
  );
  check("child session question does NOT notify", () => assert.equal(sent.length, 0));

  // Permissions from a subagent still block on the user -> still notify.
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: "ses-child-1", permission: "bash", patterns: ["make"] },
    },
  });
  check("child session permission STILL notifies", () => assert.equal(sent.length, 1));

  // The sibling root session is unaffected.
  reset();
  await hooks.event({
    event: { type: "session.updated", properties: { info: { id: "ses-root-1", title: "Parent work" } } },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-root-1" } } });
  check("root session idle still notifies", () => assert.equal(sent.length, 1));
  check("root idle title untouched", () =>
    assert.equal(title(), "[opencode...] Finished: Parent work"));
}

// =========================================================================
// 5c. Unknown session: SDK fallback resolves parentage; no client fails open
// =========================================================================
{
  // Fallback finds a parentID -> suppressed, and the result is cached.
  reset();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  let lookups = 0;
  const childClient = {
    session: {
      get: async ({ path: p }) => {
        lookups++;
        return { data: { id: p.id, parentID: "ses-root-x" } };
      },
    },
  };
  const hooks = await NtfyNotify({ directory: dir, client: childClient });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-lazy-child" } } });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-lazy-child" } } });
  check("unseen child resolved via SDK is suppressed", () => assert.equal(sent.length, 0));
  check("SDK parentage lookup is cached", () => assert.equal(lookups, 1));

  // Fallback says no parent -> notifies like any root.
  reset();
  const rootClient = { session: { get: async ({ path: p }) => ({ data: { id: p.id } }) } };
  const hooks2 = await NtfyNotify({ directory: dir, client: rootClient });
  await hooks2.event({ event: { type: "session.idle", properties: { sessionID: uid("ses-lazy-root") } } });
  check("unseen root resolved via SDK notifies", () => assert.equal(sent.length, 1));

  // No client at all (or a broken one) fails open: notification still sends.
  reset();
  const hooks3 = await NtfyNotify({ directory: dir });
  await hooks3.event({ event: { type: "session.idle", properties: { sessionID: uid("ses-noclient") } } });
  check("unknown session without client fails open (notifies)", () => assert.equal(sent.length, 1));
}

// =========================================================================
// 6. Title stays ASCII (ntfy headers are ISO-8859-1)
// =========================================================================
{
  reset();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });
  await hooks.event({
    event: { type: "session.updated", properties: { info: { id: "s", title: "Café — naïve ✨" } } },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s" } } });

  check("title is pure ASCII", () => assert.ok(!/[^\x20-\x7E]/.test(title())));
}

// =========================================================================
// 7. Send log: every attempt appends a JSONL line with the contract schema
//    {"ts","type","title","status"} — nothing more, nothing less.
// =========================================================================
{
  reset();
  resetLog();
  clearMute();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "bash", patterns: ["make deploy"] },
    },
  });
  await flush();

  const entries = readLog();
  check("sent notification appends one log line", () => assert.equal(entries.length, 1));
  check("log line has exactly the contract fields", () =>
    assert.deepEqual(Object.keys(entries[0]).sort(), ["status", "title", "ts", "type"]));
  check("log ts is valid ISO8601", () => {
    const d = new Date(entries[0].ts);
    assert.ok(!Number.isNaN(d.getTime()));
    assert.equal(d.toISOString(), entries[0].ts);
  });
  check("log type is permission", () => assert.equal(entries[0].type, "permission"));
  check("log title is the full untruncated title", () =>
    assert.equal(entries[0].title, "[opencode...] Approval needed: bash"));
  check("log status is sent", () => assert.equal(entries[0].status, "sent"));

  // idle and question attempts log their own types
  resetLog();
  await hooks.event({
    event: { type: "session.updated", properties: { info: { id: "ses-log-idle", title: "Log me" } } },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-log-idle" } } });
  await hooks["tool.execute.before"](
    { tool: "question", sessionID: "ses-log-idle", callID: "c-log" },
    { args: { questions: [{ question: "Log this?" }] } },
  );
  await flush();
  check("idle and question attempts are logged with their types", () =>
    assert.deepEqual(readLog().map((e) => [e.type, e.status]), [
      ["idle", "sent"],
      ["question", "sent"],
    ]));
}

// =========================================================================
// 8. Mute file: present -> all notification types suppressed, still logged
// =========================================================================
{
  reset();
  resetLog();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  setMute(""); // empty file = muted indefinitely
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "bash", patterns: ["rm -rf /"] },
    },
  });
  await hooks.event({
    event: { type: "session.updated", properties: { info: { id: "ses-mute", title: "Muted work" } } },
  });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses-mute" } } });
  await hooks["tool.execute.before"](
    { tool: "question", sessionID: "ses-mute", callID: "c-mute" },
    { args: { questions: [{ question: "Anyone there?" }] } },
  );
  await flush();

  check("empty mute file suppresses all notification types", () => assert.equal(sent.length, 0));
  check("muted attempts are still logged", () =>
    assert.deepEqual(readLog().map((e) => [e.type, e.status]), [
      ["permission", "muted"],
      ["idle", "muted"],
      ["question", "muted"],
    ]));
  check("muted log lines keep the contract schema", () =>
    assert.deepEqual(Object.keys(readLog()[0]).sort(), ["status", "title", "ts", "type"]));
  check("muted log line carries the full title", () =>
    assert.equal(readLog()[0].title, "[opencode...] Approval needed: bash"));

  // Future epoch mute also suppresses.
  reset();
  setMute(`${Math.floor(Date.now() / 1000) + 3600}\n`);
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "read", patterns: ["a.txt"] },
    },
  });
  check("future-epoch mute suppresses", () => assert.equal(sent.length, 0));

  // Unparseable content: the file's presence still means "quiet, please".
  reset();
  setMute("soon-ish\n");
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "read", patterns: ["b.txt"] },
    },
  });
  check("non-integer mute file suppresses", () => assert.equal(sent.length, 0));

  // Toggle applies instantly: removing the file re-enables sends, no restart.
  reset();
  clearMute();
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "read", patterns: ["c.txt"] },
    },
  });
  check("removing the mute file re-enables sends immediately", () => assert.equal(sent.length, 1));
}

// =========================================================================
// 9. Expired mute: treated as unmuted, stale file cleaned up
// =========================================================================
{
  reset();
  resetLog();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  setMute(`${Math.floor(Date.now() / 1000) - 60}\n`); // expired a minute ago
  await hooks.event({
    event: {
      type: "permission.asked",
      properties: { id: uid("perm"), sessionID: uid("ses"), permission: "bash", patterns: ["ls"] },
    },
  });
  await flush();

  check("expired mute is ignored (notification sends)", () => assert.equal(sent.length, 1));
  check("expired mute file is deleted", () => assert.ok(!fs.existsSync(muteFile)));
  check("expired-mute send is logged as sent", () =>
    assert.deepEqual(readLog().map((e) => e.status), ["sent"]));
}

// =========================================================================
// 10. Failed publish is logged as "failed" and never throws
// =========================================================================
{
  reset();
  resetLog();
  clearMute();
  const dir = makeRepo("git@github.com:leoncheng57/opencode-remote-control-and-notifications.git");
  const hooks = await NtfyNotify({ directory: dir });

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  try {
    await hooks.event({
      event: {
        type: "permission.asked",
        properties: { id: uid("perm"), sessionID: uid("ses"), permission: "bash", patterns: ["true"] },
      },
    });
    await flush();
  } finally {
    globalThis.fetch = realFetch;
  }

  check("failed fetch is logged as failed", () =>
    assert.deepEqual(readLog().map((e) => [e.type, e.status]), [["permission", "failed"]]));
}

// --- report ---------------------------------------------------------------
let failed = 0;
for (const [ok, name] of results) {
  if (!ok) failed++;
  console.log(`${ok ? "  ok" : "FAIL"}  ${name}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
