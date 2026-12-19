// Settings writes keep symlinks; the default agent, session titles and spinner verbs retain their defaults.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, lstatSync, symlinkSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic, writeJsonAtomic, loadSettings } from "../src/lib/config.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "scripts", "session-hook.cjs");

// A Claude config dir whose settings.json is a link to a shared file elsewhere.
function linkedConfig(settings) {
  const root = mkdtempSync(join(tmpdir(), "ts-link-"));
  const shared = join(root, "shared", "settings.json");
  mkdirSync(dirname(shared), { recursive: true });
  writeFileSync(shared, JSON.stringify(settings));
  const config = join(root, "config");
  mkdirSync(config);
  symlinkSync(shared, join(config, "settings.json"));
  const home = join(root, "home");
  mkdirSync(join(home, "sessions"), { recursive: true });
  return { root, shared, config, home, link: join(config, "settings.json") };
}

test("writeFileAtomic writes through a symlink and keeps the link", () => {
  const t = linkedConfig({ a: 1 });
  try {
    writeFileAtomic(t.link, '{"a":2}');
    assert.ok(lstatSync(t.link).isSymbolicLink());
    assert.equal(readFileSync(t.shared, "utf8"), '{"a":2}');
    writeJsonAtomic(t.link, { a: 3 });
    assert.ok(lstatSync(t.link).isSymbolicLink());
    assert.deepEqual(JSON.parse(readFileSync(t.shared, "utf8")), { a: 3 });
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("writeFileAtomic creates a dangling link's target and plain files in place", () => {
  const root = mkdtempSync(join(tmpdir(), "ts-dangle-"));
  try {
    const target = join(root, "elsewhere", "settings.json");
    const link = join(root, "settings.json");
    symlinkSync(target, link);
    writeFileAtomic(link, "x");
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(readFileSync(target, "utf8"), "x");
    const plain = join(root, "new", "plain.json");
    writeFileAtomic(plain, "y");
    assert.equal(readFileSync(plain, "utf8"), "y");
    assert.ok(!lstatSync(plain).isSymbolicLink());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defaultAgent, autoSessionTitle and spinnerVerbs are on by default; statusLine stays on", () => {
  const home = mkdtempSync(join(tmpdir(), "ts-defaults-"));
  const saved = process.env.TOKENSAVER_HOME;
  process.env.TOKENSAVER_HOME = home;
  try {
    const s = loadSettings();
    assert.equal(s.defaultAgent, true);
    assert.equal(s.autoSessionTitle, true);
    assert.equal(s.spinnerVerbs, true);
    assert.equal(s.statusLine, true);
  } finally {
    if (saved === undefined) delete process.env.TOKENSAVER_HOME;
    else process.env.TOKENSAVER_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});

function sessionStart(t) {
  const r = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", HOOK], {
    input: JSON.stringify({ session_id: "s1", transcript_path: join(t.root, "t.jsonl"), cwd: t.root, hook_event_name: "SessionStart", source: "startup" }),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: t.config, TOKENSAVER_HOME: t.home, TOKENSAVER_HOST: "claude" },
  });
  assert.equal(r.status, 0, r.stderr);
}

test("SessionStart with agent and spinner disabled registers the status line through the link and leaves agent and spinner alone", () => {
  const t = linkedConfig({ agent: "my-agent", permissions: { allow: ["Bash(ls)"] } });
  try {
    writeFileSync(join(t.home, "settings.json"), JSON.stringify({ defaultAgent: false, spinnerVerbs: false }));
    sessionStart(t);
    assert.ok(lstatSync(t.link).isSymbolicLink(), "settings.json is still a link");
    assert.deepEqual(readdirSync(dirname(t.shared)), ["settings.json"]);
    const s = JSON.parse(readFileSync(t.shared, "utf8"));
    assert.match(s.statusLine.command, /status-line\.cjs/);
    assert.equal(s.agent, "my-agent");
    assert.equal(s.spinnerVerbs, undefined);
    assert.deepEqual(s.permissions, { allow: ["Bash(ls)"] });
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("SessionStart with defaults sets tokensaver:code through the link", () => {
  const t = linkedConfig({});
  try {
    sessionStart(t);
    assert.ok(lstatSync(t.link).isSymbolicLink());
    assert.equal(JSON.parse(readFileSync(t.shared, "utf8")).agent, "tokensaver:code");
  } finally {
    rmSync(t.root, { recursive: true, force: true });
  }
});

test("relative link chains retain both links and cycles fail without replacing either link", () => {
  const root = mkdtempSync(join(tmpdir(), "ts-chain-"));
  try {
    const link = join(root, "first");
    const next = join(root, "second");
    symlinkSync("second", link);
    symlinkSync("target", next);
    writeFileAtomic(link, "ok");
    assert.equal(readFileSync(join(root, "target"), "utf8"), "ok");
    assert.ok(lstatSync(next).isSymbolicLink());
    rmSync(next);
    symlinkSync("first", next);
    assert.throws(() => writeFileAtomic(link, "bad"), /Too many symbolic links|ELOOP/);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(lstatSync(next).isSymbolicLink());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
