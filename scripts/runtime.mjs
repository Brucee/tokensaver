// Codex reviews the entire installed plugin. Keep npm writes outside that tree.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getHost } from "../src/host/index.mjs";
import codex from "../src/host/codex.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = file => JSON.parse(readFileSync(file, "utf8"));

export function runtimeKey(lock) {
  // A tokenSaver version bump alone doesn't change the installed packages.
  const packages = { ...lock.packages };
  delete packages[""];
  const inputs = [process.platform, process.arch, process.versions.modules,
    lock.lockfileVersion, lock.packages[""].dependencies, packages];
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

function ready(dir, manifest, lock) {
  const keys = Object.keys(manifest.dependencies).map(name => "node_modules/" + name);
  if (dir !== root) {
    for (const [key, pkg] of Object.entries(lock.packages)) {
      if (key && !pkg.dev && !pkg.optional) keys.push(key);
    }
  }
  return [...new Set(keys)].every(key => {
    try {
      return json(join(dir, key, "package.json")).version === lock.packages[key].version;
    } catch { return false; }
  });
}

function install(dir, command) {
  const windows = process.platform === "win32";
  process.stderr.write("tokensaver: installing dependencies...\n");
  const result = spawnSync(windows ? "npm.cmd" : "npm",
    [command, "--omit=dev", "--no-audit", "--no-fund", "--no-bin-links", "--ignore-scripts"], {
      cwd: dir, shell: windows, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
    });
  if (result.status !== 0) throw result.error ?? Error("npm " + command + " failed in " + dir);
}

// A host that kills the server during npm ci leaves its staging directory
// behind. Another server may still be installing, so remove only old ones.
function removeStaleInstalls(parent) {
  try {
    for (const name of readdirSync(parent)) {
      const path = join(parent, name);
      if (name.startsWith(".install-") && Date.now() - statSync(path).mtimeMs > 3600000) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  } catch { /* Cleanup must never stop the server. */ }
}

function populate(dir, manifest, lock) {
  const parent = resolve(dir, "..");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(parent, ".install-"));
  try {
    writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(stage, "package-lock.json"), JSON.stringify(lock));
    install(stage, "ci");
    if (!ready(stage, manifest, lock)) throw Error("Incomplete npm install in " + stage);
    try {
      renameSync(stage, dir);
    } catch (error) {
      // Another MCP server may have completed the same install first.
      if (!ready(dir, manifest, lock)) throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function useRuntime({ allowInstall = false } = {}) {
  const external = getHost().name === "codex" ||
    (!process.env.TOKENSAVER_HOST && existsSync(join(root, ".codex-plugin")));
  if (!external && !allowInstall) return;
  const manifest = json(join(root, "package.json"));
  const lock = json(join(root, "package-lock.json"));
  if (!external) {
    if (!ready(root, manifest, lock)) {
      install(root, "install");
      if (!ready(root, manifest, lock)) throw Error("Incomplete plugin dependency installation");
    }
    return;
  }
  if (!Module.registerHooks) throw Error("Use Node 22.16+ LTS or Node 24+ for Codex");
  const home = process.env.TOKENSAVER_HOME || codex.homeDir();
  const dir = resolve(home, "runtime", runtimeKey(lock));
  const rel = relative(root, dir);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw Error("Set TOKENSAVER_HOME outside the plugin directory");
  if (allowInstall) removeStaleInstalls(resolve(dir, ".."));
  if (existsSync(dir)) {
    if (!ready(dir, manifest, lock)) throw Error("Incomplete runtime. Move aside " + dir + " and restart tokenSaver.");
  } else {
    if (!allowInstall) return; // Local CLI checkouts can use their own node_modules.
    populate(dir, manifest, lock);
  }
  // Resolve only direct package imports issued by tokenSaver. Third-party
  // modules retain their own resolution context, including nested versions.
  const base = pathToFileURL(join(dir, "package.json")).href;
  const prefix = pathToFileURL(root).href;
  const names = Object.keys(manifest.dependencies);
  Module.registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(prefix) &&
          names.some(name => specifier === name || specifier.startsWith(name + "/"))) {
        return next(specifier, { ...context, parentURL: base });
      }
      return next(specifier, context);
    },
  });
}
