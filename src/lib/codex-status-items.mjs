// A selected provider replaces the whole Codex footer. Rebuild the items the
// user configured from the snapshot, with the wording of codex-cli 0.180.
// The snapshot has no pull request, branch changes or task progress.
import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

function tokens(n) {
  if (n < 1000) return String(n);
  const [scale, suffix] = n >= 999.5e9 ? [1e12, "T"] : n >= 999.5e6 ? [1e9, "B"] : n >= 999.5e3 ? [1e6, "M"] : [1e3, "K"];
  const scaled = n / scale;
  return Number(scaled.toFixed(scaled < 10 ? 2 : scaled < 100 ? 1 : 0)) + suffix;
}

function windowLabel(minutes) {
  const near = (expected) => minutes >= expected * 0.95 && minutes <= expected * 1.05;
  return near(300) ? "5h" : near(1440) ? "daily" : near(10080) ? "weekly" : near(43200) ? "monthly" : near(525600) ? "annual" : undefined;
}

// Local time, with the date unless the limit resets today. Codex's own footer has no reset time.
function resetTime(seconds) {
  const at = new Date(seconds * 1000), now = new Date();
  if (!seconds || !(at > now)) return "";
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  const day = at.toDateString() === now.toDateString() ? ""
    : at.getDate() + " " + at.toLocaleString("en-US", { month: "short" }) + " ";
  return " (resets " + day + time + ")";
}

function limit(state, weekly) {
  const limits = state.account?.rate_limits?.find((l) => l.limit_id === "codex");
  const windows = [[limits?.primary_limit, "usage"], [limits?.secondary_limit, "secondary usage"]]
    .filter(([w]) => w)
    .map(([w, fallback]) => ({ label: windowLabel(w.window_minutes) ?? fallback, used: w.used_percent, resetsAt: w.resets_at }));
  const find = (label) => windows.find((w) => w.label === label);
  const picked = weekly ? find("weekly") ?? (limits?.secondary_limit ? windows.at(-1) : undefined)
    : find("5h") ?? windows.find((w) => w.label !== "weekly");
  return picked && picked.label + " " + Math.min(100, Math.max(0, 100 - picked.used)).toFixed(0) + "% left" + resetTime(picked.resetsAt);
}

function directory(cwd) {
  const home = homedir();
  if (cwd === home) return "~";
  return cwd.startsWith(home + sep) ? "~" + cwd.slice(home.length) : cwd;
}

// Read .git directly: starting git once per second would be wasteful.
function repository(cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const git = join(dir, ".git");
    const stat = statSync(git, { throwIfNoEntry: false });
    if (stat) return { root: dir, git: stat.isDirectory() ? git : resolve(dir, readFileSync(git, "utf8").replace(/^gitdir:/, "").trim()) };
    if (dirname(dir) === dir) return undefined;
  }
}

function branch(cwd) {
  const repo = repository(cwd);
  return repo && /^ref: refs\/heads\/(.+)/.exec(readFileSync(join(repo.git, "HEAD"), "utf8"))?.[1];
}

const reasoning = ({ thread: { model } }) =>
  !model.reasoning_level || model.reasoning_level === "none" ? "default" : model.reasoning_level;
const context = (s) => s.thread.usage.context;
const total = (s) => s.thread.usage.total;
const some = (value, format) => value == null ? undefined : format(value);

// id: [theme color, text]. An undefined text omits the item for now.
const ITEMS = {
  "model": ["model", (s) => s.thread.model.display_name],
  "model-with-reasoning": ["model", (s) => [s.thread.model.display_name, reasoning(s),
    s.thread.model.service_tier_display_name?.toLowerCase()].filter(Boolean).join(" ")],
  "reasoning": ["model", reasoning],
  "provider": ["model", (s) => "provider: " + s.thread.model.provider],
  "current-dir": ["path", (s) => directory(s.thread.workspace.cwd)],
  "project-name": ["path", (s) => some(repository(s.thread.workspace.cwd), (repo) => basename(repo.root))],
  "git-branch": ["branch", (s) => branch(s.thread.workspace.cwd)],
  "run-state": ["state", (s) => s.thread.agent.state.replace(/^./, (c) => c.toUpperCase())],
  "context-remaining": ["usage", (s) => some(context(s).used_percentage, (n) => "Context " + (100 - n) + "% left")],
  "context-used": ["usage", (s) => some(context(s).used_percentage, (n) => "Context " + n + "% used")],
  "context-window-size": ["usage", (s) => some(context(s).context_window_size, (n) => tokens(n) + " window")],
  "used-tokens": ["usage", (s) => {
    const t = total(s);
    const used = t && t.total_input_tokens - t.cache_read_input_tokens + t.output_tokens;
    return used > 0 ? tokens(used) + " used" : undefined;
  }],
  "total-input-tokens": ["usage", (s) => some(total(s), (t) => tokens(t.total_input_tokens) + " in")],
  "total-output-tokens": ["usage", (s) => some(total(s), (t) => tokens(t.output_tokens) + " out")],
  "thread-credits": ["usage", (s) => some(s.thread.usage.cost?.total_credits, (n) => +n.toFixed(2) + " credits")],
  "estimated-thread-cost": ["usage", (s) => some(s.thread.usage.cost?.total_cost_usd, (n) => "$" + n.toFixed(2))],
  "five-hour-limit": ["limit", (s) => limit(s, false)],
  "weekly-limit": ["limit", (s) => limit(s, true)],
  "codex-version": ["metadata", (s) => s.app.cli_version],
  "hostname": ["metadata", () => hostname()],
  "thread-id": ["metadata", (s) => s.thread.id],
  "profile": ["metadata", (s) => some(s.config.profile, (name) => "profile: " + name)],
  "permissions": ["mode", (s) => s.thread.permissions?.display_name],
  "approval-mode": ["mode", (s) => some(s.thread.approval, (a) => a.policy !== "on-request" ? a.policy
    : a.reviewer === "auto-review" ? "Approve for me" : "Ask for approval")],
  "fast-mode": ["mode", (s) => s.thread.model.service_tier_display_name ?? "Standard"],
  "daybreak": ["mode", (s) => s.thread.model.access_program?.startsWith("daybreak") ? "Daybreak on" : "Daybreak off"],
  "raw-output": ["mode", (s) => s.app.display_mode === "raw" ? "raw output" : undefined],
  "thread-name": ["thread", (s) => s.thread.name],
  "thread-title": ["thread", (s) => s.thread.name ?? s.thread.id],
  "workspace-headline": ["thread", (s) => s.account?.workspace?.headline],
};

// One text element per available item. Bad data in one item must not hide the others.
export function codexStatusItems(state) {
  const out = [];
  for (const id of state?.config?.statusline_items ?? []) {
    if (!Object.hasOwn(ITEMS, id)) continue;
    const [color, text] = ITEMS[id];
    try {
      const value = text(state);
      if (value) out.push({ type: "text", props: { color: "status-" + color }, children: [value] });
    } catch { /* Field missing in this Codex version. */ }
  }
  return out;
}
