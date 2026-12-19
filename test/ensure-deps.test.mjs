// The first-run dependency install must not create symlinks in the plugin tree:
// Codex refuses to run a plugin's hooks when it finds one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, cpSync, copyFileSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("ensure-deps installs with --no-bin-links", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ts-deps-"));
  try {
    // A plugin root without node_modules, so the install runs.
    const plugin = join(dir, "plugin");
    mkdirSync(join(plugin, "scripts"), { recursive: true });
    cpSync(join(ROOT, "src", "host"), join(plugin, "src", "host"), { recursive: true });
    copyFileSync(join(ROOT, "package-lock.json"), join(plugin, "package-lock.json"));
    for (const f of ["runtime.mjs", "ensure-deps.cjs", "node-launcher.cjs", "node-launcher-constants.cjs"]) {
      copyFileSync(join(ROOT, "scripts", f), join(plugin, "scripts", f));
    }
    copyFileSync(join(ROOT, "package.json"), join(plugin, "package.json"));
    // A fake npm that records its arguments and fails, so no server starts.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const argsFile = join(dir, "npm-args");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexit 1\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const r = spawnSync(process.execPath, [join(plugin, "scripts", "ensure-deps.cjs")], {
      encoding: "utf8",
      env: { ...process.env, TOKENSAVER_HOST: "claude", PATH: bin + delimiter + process.env.PATH, TOKENSAVER_NODE: process.execPath },
    });
    assert.equal(r.status, 1, r.stderr);
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    assert.equal(args[0], "install");
    assert.ok(args.includes("--no-bin-links"), args.join(" "));
    assert.ok(args.includes("--omit=dev"), args.join(" "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
