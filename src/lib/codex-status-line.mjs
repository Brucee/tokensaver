// Codex CLI footer. Codex reads this resource about once per second and passes
// the displayed thread, so use only the saved session state, never the rollout.
import { loadSettings } from "./config.mjs";
import { loadSessionState, sessionStatsSummary } from "./savings.mjs";
import { compactNumber, plainCount } from "./format.mjs";
import { codexStatusItems } from "./codex-status-items.mjs";

export const STATUS_LINE_URI = "ui://tokensaver/footer";
export const STATUS_LINE_META = {
  "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: STATUS_LINE_URI }] },
};
const STATE_KEY = "com.openai/codex-statusline-state";

// First line: the user's own Codex items. Second line: tokenSaver.
// A null tree clears the footer.
export function codexStatusLine(meta) {
  const state = meta?.[STATE_KEY];
  const items = codexStatusItems(state).flatMap((item, i) => i ? [" · ", item] : [item]);
  const lines = items.length ? [{ type: "text", children: items }] : [];
  const settings = loadSettings();
  if (settings.enabled !== false && settings.statusLine !== false) lines.push(savingsLine(state?.thread?.id));
  return lines.length ? { type: "col", props: { gap: 0 }, children: lines } : null;
}

function savingsLine(threadId) {
  const stats = sessionStatsSummary(loadSessionState(threadId), threadId);
  const calls = stats.totalSaverCalls;
  const parts = [calls + (calls === 1 ? " call" : " calls")];
  for (const [kind, n] of Object.entries(stats.saverCallsByKind)) parts.push(kind + " " + plainCount(n));
  if (stats.compression.compared) {
    parts.push(compactNumber(stats.compression.reduced) + " fewer output tokens (" + stats.compression.percent + "%)");
  }
  // Only calls made outside scripts have a roundtrip estimate.
  if (stats.callsSaved >= 0.5) parts.push("est. " + plainCount(stats.callsSaved) + " roundtrips saved");
  return {
    type: "row",
    props: { gap: 1, rowGap: 0, wrap: "wrap" },
    children: [
      { type: "text", props: { color: "status-usage" }, children: [{ type: "bold", children: ["tokenSaver"] }] },
      { type: "text", children: [parts.join(" · ")] },
    ],
  };
}
