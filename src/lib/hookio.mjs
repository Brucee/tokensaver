// Hook I/O helpers: read the JSON envelope Claude Code pipes to stdin,
// write hook output JSON to stdout, and wrap entrypoints so they never throw.

const IDLE_TIMEOUT_MS = 60;     // empty pipe or non-object input
const OVERALL_TIMEOUT_MS = 3000; // hard cap — must cover large envelopes, not just idle stdin

// A host sends one envelope. It may keep the pipe open until we reply.
// Parse at a possible object boundary instead of waiting for the idle timer.
export function readHookEnvelope({
  input = process.stdin,
  idleAfterDataInMs = IDLE_TIMEOUT_MS,
  overallTimeoutInMs = OVERALL_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve) => {
    let raw = "", idle, objectStarted = false;
    const overall = setTimeout(finish, overallTimeoutInMs);
    function done(value) {
      clearTimeout(idle);
      clearTimeout(overall);
      input.off("data", data);
      input.off("end", finish);
      input.off("error", finish);
      input.pause();
      resolve({raw, value});
    }
    function finish() {
      let value;
      try { value = JSON.parse(raw); } catch {}
      done(value);
    }
    function data(chunk) {
      raw += chunk;
      clearTimeout(idle);
      objectStarted ||= chunk.trimStart().startsWith("{");
      if (objectStarted) {
        // A nested object can also end a chunk. Wait for more bytes if
        // parsing fails, bounded by EOF or the overall timeout.
        if (!chunk.trimEnd().endsWith("}")) return;
        let value;
        try { value = JSON.parse(raw); } catch { return; }
        return done(value);
      }
      idle = setTimeout(finish, idleAfterDataInMs);
    }
    input.setEncoding("utf8");
    input.on("data", data);
    input.on("end", finish);
    input.on("error", finish);
    idle = setTimeout(finish, idleAfterDataInMs);
  });
}

export async function readStdinJson(opts) {
  return (await readHookEnvelope(opts)).raw;
}

export async function readHookInput(opts) {
  return (await readHookEnvelope(opts)).value;
}

export function writeHookOutput(value, onWritten) {
  process.stdout.write(JSON.stringify(value), onWritten);
}

export function additionalContext(text) {
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext: text } };
}

// Wrap a hook/entrypoint main: catch everything, log to stderr, exit 0 so a
// broken hook can never block the host session.
export function safeMain(name, fn) {
  Promise.resolve()
    .then(fn)
    .catch((err) => {
      try {
        process.stderr.write(`[tokensaver:${name}] ${err?.stack ?? err}\n`);
      } catch {}
    })
    .finally(() => process.exit(0));
}
