// cmux-question-notify plugin for OpenCode
//
// Fires a local cmux notification (pinned to the launching surface) when the
// agent uses the `question` tool, so a waiting prompt is visible on the desktop
// even when you're looking at another pane. Complements ntfy-notify.js, which
// covers the same event with a remote push.
//
// IMPORTANT: no "install once" guard. `opencode web` creates one plugin
// instance per project directory, each with its own event bus, so hooks must
// register for every instance (see README "Upstream bugs" #3). The hook is
// per-session and fires once per question, so no cross-instance dedupe is
// needed.
//
// No-ops outside cmux (CMUX_SURFACE_ID unset). Override the binary with
// CMUX_OPENCODE_CMUX_BIN if `cmux` is not on PATH.

import { spawn } from "node:child_process";

const CMUXQuestionNotify = async () => {
  return {
    "tool.execute.before": async (input) => {
      if (input?.tool !== "question" || !process.env.CMUX_SURFACE_ID) return;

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
