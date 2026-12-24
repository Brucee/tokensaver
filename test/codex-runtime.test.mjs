import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeKey } from "../scripts/runtime.mjs";

test("Codex installs outside the plugin, reuses unchanged dependencies and isolates changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ts runtime "));
  const plugin = join(dir, "installed plugin");
  const home = join(dir, "home");
  const cache = join(home, "runtime");
  const dep = "example-dependency";
  const manifest = { version: "1.0.0", dependencies: { [dep]: "^1" } };
  const entry = { version: "1.0.0", integrity: "test" };
  const lock = { lockfileVersion: 3, packages: { "": manifest, ["node_modules/" + dep]: entry } };
  const save = () => {
    writeFileSync(join(plugin, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(plugin, "package-lock.json"), JSON.stringify(lock));
  };
  try {
    for (const file of ["src/host", "scripts/runtime.mjs", "scripts/ensure-deps.cjs",
      "scripts/node-launcher.cjs", "scripts/node-launcher-constants.cjs"]) {
      cpSync(join(import.meta.dirname, "..", file), join(plugin, file), { recursive: true });
    }
    mkdirSync(join(plugin, "servers"));
    writeFileSync(join(plugin, "servers/code-server.mjs"),
      'import value from "example-dependency"; console.log(value, (await import("example-dependency/sub")).default);');
    // Simulate npm in the child process, without a network or shell dependency.
    const stub = join(dir, "fake-npm.cjs");
    writeFileSync(stub, `
      const fs = require("node:fs"), path = require("node:path");
      require("node:child_process").spawnSync = (_, args, {cwd}) => {
        if (process.env.NO_INSTALL) return {status:1};
        if (args[0] !== "ci" || !["--no-bin-links","--ignore-scripts","--omit=dev"].every(x=>args.includes(x))) throw Error("flags");
        const version = require(path.join(cwd,"package-lock.json")).packages["node_modules/example-dependency"].version;
        const dest = path.join(cwd,"node_modules/example-dependency");
        fs.mkdirSync(dest, {recursive:true});
        fs.writeFileSync(path.join(dest,"package.json"), JSON.stringify({version, type:"module",
          exports:{".":"./index.js","./sub":"./index.js"}}));
        fs.writeFileSync(path.join(dest,"index.js"), "export default "+JSON.stringify(version));
        return {status:0};
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const run = (extra = {}) => spawnSync(process.execPath, ["--require", stub, join(plugin, "scripts/ensure-deps.cjs")], {
      encoding: "utf8", cwd: dir,
      env: { ...process.env, TOKENSAVER_HOME: home, TOKENSAVER_HOST: "codex", ...extra },
    });
    save();
    assert.equal(run({ NO_INSTALL: "1" }).status, 1);
    assert.deepEqual(readdirSync(cache), []);
    // Interrupted installs: only the old one is removed, the other may be running.
    for (const name of [".install-old", ".install-new"]) {
      mkdirSync(join(cache, name, "node_modules"), { recursive: true });
    }
    utimesSync(join(cache, ".install-old"), new Date(0), new Date(0));
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), "1.0.0 1.0.0");
    const key = runtimeKey(lock);
    assert.deepEqual(readdirSync(cache).sort(), [".install-new", key].sort());
    rmSync(join(cache, ".install-new"), { recursive: true });
    manifest.version = "1.0.1";
    save();
    assert.equal(run({ NO_INSTALL: "1" }).stdout, first.stdout);
    entry.version = "1.0.1";
    save();
    assert.equal(run().stdout.trim(), "1.0.1 1.0.1");
    assert.deepEqual(readdirSync(cache).sort(), [key, runtimeKey(lock)].sort());
    assert.equal(existsSync(join(plugin, "node_modules")), false);
    assert.equal(run({ TOKENSAVER_HOME: plugin }).status, 1);
    assert.equal(existsSync(join(plugin, "runtime")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
