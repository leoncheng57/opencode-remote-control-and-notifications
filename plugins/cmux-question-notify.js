// cmux-question-notify plugin for OpenCode
//
// Fires a local cmux notification (pinned to the launching surface) when the
// agent uses the `question` tool, so a waiting prompt is visible on the desktop
// even when you're looking at another pane. Complements ntfy-notify.js, which
// covers the same event with a remote push.
//
// Subagent sessions (Task tool children, created with a parentID) are skipped:
// their question calls never reach the user's prompt UI, so notifying for them
// is pure noise. Parentage is learned from session.created/updated events —
// subagents are always created mid-turn, while this plugin is already running,
// so the event feed is a complete source of truth here.
//
// IMPORTANT: no "install once" guard. `opencode web` creates one plugin
// instance per project directory, each with its own event bus, so hooks must
// register for every instance (see README "Upstream bugs" #3). The hook is
// per-session and fires once per question, so no cross-instance dedupe is
// needed — but the child-session set IS shared on globalThis so every
// instance sees sessions created under any of them.
//
// No-ops outside cmux (CMUX_SURFACE_ID unset). Override the binary with
// CMUX_OPENCODE_CMUX_BIN if `cmux` is not on PATH.

import { spawn } from "node:child_process";

const STATE_KEY = Symbol.for("opencode.cmux.question.notify.state.v1");
const MAX_TRACKED = 200;

const state = (globalThis[STATE_KEY] ||= {
  childSessions: new Set(), // session IDs created with a parentID (subagents)
});

const CMUXQuestionNotify = async () => {
  return {
    event: async ({ event }) => {
      if (!event) return;
      if (event.type !== "session.created" && event.type !== "session.updated") return;
      const info = (event.properties && event.properties.info) || {};
      if (info.id && info.parentID) {
        state.childSessions.add(info.id);
        while (state.childSessions.size > MAX_TRACKED) {
          state.childSessions.delete(state.childSessions.values().next().value);
        }
      }
    },
    "tool.execute.before": async (input) => {
      if (input?.tool !== "question" || !process.env.CMUX_SURFACE_ID) return;
      if (input.sessionID && state.childSessions.has(input.sessionID)) return; // subagent question

      const args = [
        "notify",
        "--surface",
        process.env.CMUX_SURFACE_ID,
        "--title",
        "OpenCode",
        "--subtitle",
        "Input needed",
        "--body",
        "Agent is asking a question",
      ];
      const child = spawn(process.env.CMUX_OPENCODE_CMUX_BIN || "cmux", args, {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    },
  };
};

export { CMUXQuestionNotify };
export default CMUXQuestionNotify;
