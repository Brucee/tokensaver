import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { codexStatusItems } from "../src/lib/codex-status-items.mjs";
import { codexStatusLine } from "../src/lib/codex-status-line.mjs";

// Shape of StatuslineState in codex-cli 0.180.
const snapshot = (items, patch = {}) => ({
  account: { rate_limits: [{ limit_id: "codex", limit_name: null,
    primary_limit: { used_percent: 12.4, window_minutes: 300, resets_at: 1 },
    secondary_limit: { used_percent: 40, window_minutes: 10080, resets_at: 1 } }] },
  app: { cli_version: "0.180.0", ui_extensions_version: 1, display_mode: "standard" },
  config: { statusline_items: items },
  thread: {
    id: "thread-a", name: null, agent: { state: "working" },
    model: { display_name: "GPT-6.3 Astra", provider: "openai", reasoning_level: "high", service_tier_display_name: "Fast" },
    workspace: { cwd: join(homedir(), "project") },
    usage: { context: { context_window_size: 400000, used_tokens: 60000, used_percentage: 13 },
      total: { total_input_tokens: 90000, cache_read_input_tokens: 50000, cache_write_input_tokens: 1000, other_input_tokens: 39000, output_tokens: 6700 } },
    approval: { policy: "on-request", reviewer: "user" },
    permissions: { display_name: "Workspace", type: "disabled" },
    ...patch,
  },
});
const texts = (state) => codexStatusItems(state).map((item) => item.children[0]);

test("Codex items keep the configured order, wording and theme colors", () => {
  const items = ["model-with-reasoning", "current-dir", "context-used", "five-hour-limit", "weekly-limit",
    "context-window-size", "used-tokens", "permissions", "approval-mode"];
  assert.deepEqual(texts(snapshot(items)), ["GPT-6.3 Astra high fast", join("~", "project"), "Context 13% used",
    "5h 88% left", "weekly 60% left", "400K window", "46.7K used", "Workspace", "Ask for approval"]);
  assert.deepEqual(codexStatusItems(snapshot(["weekly-limit"]))[0].props, { color: "status-limit" });
  assert.deepEqual(texts(snapshot([...items].reverse())), texts(snapshot(items)).reverse());
});

test("Codex items with missing, unknown or unsupported data are omitted", () => {
  const bare = snapshot(["model", "context-used", "used-tokens", "permissions", "approval-mode", "thread-name",
    "pull-request-number", "task-progress", "constructor", "future-item", "run-state"],
    { usage: { context: {} }, approval: undefined, permissions: undefined });
  assert.deepEqual(texts(bare), ["GPT-6.3 Astra", "Working"]);
  assert.deepEqual(texts({ config: { statusline_items: ["model", "five-hour-limit", "codex-version"] } }), []);
  assert.deepEqual(texts(undefined), []);
});

test("Codex limits: a weekly primary window is not shown as the five-hour limit", () => {
  const state = snapshot(["five-hour-limit", "weekly-limit"]);
  state.account.rate_limits[0] = { limit_id: "codex", secondary_limit: null,
    primary_limit: { used_percent: 25, window_minutes: 10080 } };
  assert.deepEqual(texts(state), ["weekly 75% left"]);
});

test("Codex limits show the local reset time, with the date when it is not today", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 24, 10, 0) });
  const state = snapshot(["five-hour-limit", "weekly-limit"]);
  const [limits] = state.account.rate_limits;
  limits.primary_limit.resets_at = new Date(2026, 11, 24, 14, 5) / 1000;
  limits.secondary_limit.resets_at = new Date(2026, 11, 28, 9, 30) / 1000;
  assert.deepEqual(texts(state), ["5h 88% left (resets 14:05)", "weekly 60% left (resets 28 Dec 09:30)"]);
  limits.primary_limit.resets_at = null;
  limits.secondary_limit.resets_at = new Date(2026, 11, 24, 9, 0) / 1000; // Stale snapshot.
  assert.deepEqual(texts(state), ["5h 88% left", "weekly 60% left"]);
});

test("Codex project and branch come from .git, including worktrees", () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-items-"));
  try {
    const main = join(dir, ".git"), tree = join(dir, "tree");
    mkdirSync(join(main, "worktrees", "tree"), { recursive: true });
    mkdirSync(join(tree, "src"), { recursive: true });
    writeFileSync(join(main, "HEAD"), "ref: refs/heads/feature/x\n");
    writeFileSync(join(main, "worktrees", "tree", "HEAD"), "ref: refs/heads/other\n");
    writeFileSync(join(tree, ".git"), "gitdir: " + join(main, "worktrees", "tree") + "\n");
    const at = (cwd) => texts(snapshot(["project-name", "git-branch"], { workspace: { cwd } }));
    assert.deepEqual(at(dir), [basename(dir), "feature/x"]);
    assert.deepEqual(at(join(tree, "src")), ["tree", "other"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex footer puts the configured items above tokenSaver and keeps them when it is off", () => {
  const home = mkdtempSync(join(tmpdir(), "ts-footer-items-"));
  const previous = process.env.TOKENSAVER_HOME;
  process.env.TOKENSAVER_HOME = home;
  try {
    const meta = { "com.openai/codex-statusline-state": snapshot(["model", "context-used"]) };
    const tree = codexStatusLine(meta);
    assert.equal(tree.type, "col");
    assert.equal(tree.children.length, 2);
    assert.deepEqual(tree.children[0].children.map((c) => c.children?.[0] ?? c), ["GPT-6.3 Astra", " · ", "Context 13% used"]);
    assert.match(JSON.stringify(tree.children[1]), /tokenSaver.*0 calls/);
    writeFileSync(join(home, "settings.json"), '{"statusLine":false}');
    assert.equal(codexStatusLine(meta).children.length, 1);
  } finally {
    if (previous === undefined) delete process.env.TOKENSAVER_HOME;
    else process.env.TOKENSAVER_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});
