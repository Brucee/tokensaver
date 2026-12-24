import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "ts-save-"));
process.env.TOKENSAVER_HOME = HOME;

const { updateSessionFromTranscript, loadSessionState, equivalentCallsFor, savingsFor, pricingFor, lifetimeStats, scanTranscriptDelta } =
  await import("../src/lib/savings.mjs");

const SID = "testsession1";
const TP = join(HOME, "t.jsonl");

function assistant(requestId, model, usage, toolUses = []) {
  return JSON.stringify({
    type: "assistant",
    requestId,
    message: {
      model,
      stop_reason: "tool_use",
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 500, ...usage },
      content: toolUses.map((t) => ({ type: "tool_use", id: t.id, name: t.name, input: t.input ?? {} })),
    },
  });
}

function toolResult(id, isError = false) {
  return JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] } });
}

const SEARCH = "mcp__plugin_tokensaver_code__Search";
const EDIT = "mcp__plugin_tokensaver_code__Edit";
const SQL = "mcp__plugin_tokensaver_code__Sql";

before(() => {
  writeFileSync(TP, "");
});
after(() => rmSync(HOME, { recursive: true, force: true }));

test("equivalentCallsFor weights", () => {
  assert.equal(equivalentCallsFor(SEARCH, {}), 2);
  assert.equal(equivalentCallsFor(SEARCH, { file_glob_patterns: ["a", "b", "c"], content_regex: "x", summary: true }), 2 + 2 + 1 + 1);
  assert.equal(equivalentCallsFor(SQL, {}), 5);
  assert.equal(equivalentCallsFor(EDIT, { edits: [{ file_path: "a" }, { file_path: "b" }, { file_path: "a" }] }), 3 + 2);
  assert.equal(equivalentCallsFor("Read", {}), 0);
});

test("pricingFor boundary match", () => {
  assert.equal(pricingFor("claude-sonnet-4-6").inputPerMillion, 3);
  assert.equal(pricingFor("us.anthropic.claude-opus-4-5-20251001-v1:0").inputPerMillion, 5);
  assert.equal(pricingFor("claude-sonnet-x").inputPerMillion, 3); // falls back, no false match
  assert.equal(pricingFor(undefined).inputPerMillion, 3);
  assert.equal(pricingFor("gpt-5.4-mini").outputPerMillion, 4.5);
});

test("savingsFor formula", () => {
  const s = savingsFor(5, 1000, 10000, 500, 200, "claude-sonnet-4-6");
  assert.equal(s.callsSaved, 4);
  assert.equal(s.timeSavedInMs, 4 * 8800);
  assert.equal(s.tokensSaved, 4 * 1000 + 4 * 10000 + 4 * 500 + 4 * 200);
});

test("incremental transcript scan counts only successful own-tool calls", () => {
  const lines = [
    assistant("req1", "claude-sonnet-4-6", {}, [{ id: "t1", name: SEARCH, input: { content_regex: "foo" } }, { id: "t2", name: "Read", input: {} }]),
    toolResult("t1"),
    assistant("req2", "claude-sonnet-4-6", {}, [{ id: "t3", name: SQL, input: { sql: "select 1" } }]),
    toolResult("t3"),
  ].join("\n") + "\n";
  writeFileSync(TP, lines);
  const state = updateSessionFromTranscript(SID, TP);
  assert.equal(state.totalSaverCalls, 2);           // t1 + t3 (t2 not ours)
  assert.equal(state.equivalentNativeToolCalls, 3 + 5); // Search(2+1 regex) + Sql(5)
  assert.equal(state.usage.turnCount, 2);
  assert.deepEqual(state.saverCallsByKind, { Search: 1, Sql: 1 });
  assert.equal(state.parent.lastContextTokens, 1000 + 5000 + 500); // last turn's input + cache read + cache write
  // equiv 8 native calls → 8/1.29 roundtrips, minus the 2 saver calls
  assert.ok(Math.abs(state.accumulatedSavings.callsSaved - (8 / 1.29 - 2)) < 1e-9);
  assert.ok(state.accumulatedSavings.costSavedInUsd > 0);
});

test("legacy numeric pending entries still credit as kind other", () => {
  const extra = join(HOME, "legacy.jsonl");
  writeFileSync(extra, toolResult("legacy1") + "\n");
  const r = scanTranscriptDelta(extra, 0, undefined, new Map([["legacy1", 4]]));
  assert.equal(r.scan.saverCalls, 1);
  assert.equal(r.scan.equivalentNativeToolCalls, 4);
  assert.deepEqual(r.scan.saverCallsByKind, { other: 1 });
});

test("errored tool_result does not count", () => {
  const lines = [
    assistant("req3", "claude-sonnet-4-6", {}, [{ id: "t9", name: SQL, input: {} }]),
    toolResult("t9", true),
  ].join("\n") + "\n";
  appendFileSync(TP, lines);
  const state = updateSessionFromTranscript(SID, TP);
  assert.equal(state.totalSaverCalls, 2); // unchanged — t9 was an error
});

test("incremental re-scan with no new bytes is a no-op", () => {
  const before1 = loadSessionState(SID);
  const state = updateSessionFromTranscript(SID, TP);
  assert.equal(state.totalSaverCalls, before1.totalSaverCalls);
  assert.equal(state.usage.turnCount, before1.usage.turnCount);
});

test("requestId dedup on resumed scan", () => {
  // Re-append an already-seen requestId — must not double-count usage.
  appendFileSync(TP, assistant("req2", "claude-sonnet-4-6", {}) + "\n");
  const state = updateSessionFromTranscript(SID, TP);
  assert.equal(state.usage.turnCount, 3); // req1, req2, req3 — not 4
});

test("Code Mode keeps virtual calls across scans without billing extra turns or estimating roundtrips", () => {
  const path = join(HOME, "repl.jsonl");
  const model = "claude-opus-5-5";
  const virtual = (id, name) => JSON.stringify({
    type: "assistant", isVirtual: true,
    message: {
      model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: "tool_use", id, name, input: {} }],
    },
  });
  writeFileSync(path, [
    assistant("r1", model, {}, [{ id: "outer", name: "REPL" }]),
    virtual("repl_a", SEARCH), virtual("toolu_cc_b", SQL), virtual("repl_c", EDIT),
  ].join("\n") + "\n");
  const first = updateSessionFromTranscript("repl", path);
  assert.equal(first.usage.turnCount, 1);
  assert.equal(first.usage.toolUseCount, 4);
  assert.equal(first.parent.model, model);
  assert.equal(first.parent.lastContextTokens, 6500);
  appendFileSync(path, [toolResult("toolu_cc_b"), toolResult("repl_c", true), toolResult("repl_a")].join("\n") + "\n");
  const state = updateSessionFromTranscript("repl", path);
  assert.equal(state.totalSaverCalls, 2);
  assert.equal(state.codeModeCalls, 2);
  assert.deepEqual(state.saverCallsByKind, { Search: 1, Sql: 1 });
  assert.equal(state.equivalentNativeToolCalls, 7);
  assert.equal(state.accumulatedSavings.callsSaved, 0);
  assert.equal(state.accumulatedSavings.tokensSaved, 0);
  assert.equal(state.accumulatedSavings.costSavedInUsd, 0);
  assert.equal(Object.values(state.dailySavings).reduce((n, d) => n + d.toolCallCount, 0), 2);
});

test("lifetimeStats aggregates sessions", () => {
  const lt = lifetimeStats();
  assert.ok(lt.callsSaved > 4);
  assert.equal(lt.timeSavedInMs, lt.callsSaved * 8800);
  assert.equal(lt.sessionCount, 1);
});

test("two compactions and a resume neither lose nor repeat savings", () => {
  const path = join(HOME, "compactions.jsonl");
  const id = "compactions";
  const model = "claude-sonnet-4-6";
  const work = (n) => assistant("r" + n, model, {}, [{ id: "c" + n, name: SEARCH }]) + "\n" + toolResult("c" + n) + "\n";
  const compaction = (n) => [
    { type: "system", subtype: "compact_boundary", uuid: "b" + n, compactMetadata: { trigger: "auto" } },
    { type: "user", isCompactSummary: true, message: { role: "user", content: "Summary of " + SEARCH } },
  ].map((r) => JSON.stringify(r) + "\n").join("");
  writeFileSync(path, work(1));
  const first = updateSessionFromTranscript(id, path);
  const perCall = first.accumulatedSavings.callsSaved;
  assert.ok(perCall > 0);
  for (const n of [1, 2]) {
    appendFileSync(path, compaction(n));
    assert.equal(updateSessionFromTranscript(id, path).totalSaverCalls, n);
    appendFileSync(path, work(n + 1));
    updateSessionFromTranscript(id, path);
  }
  // Resume: the same file again with no new bytes, then one more call.
  assert.equal(updateSessionFromTranscript(id, path).totalSaverCalls, 3);
  appendFileSync(path, work(4));
  const state = updateSessionFromTranscript(id, path);
  assert.equal(state.totalSaverCalls, 4);
  assert.equal(state.usage.turnCount, 4);
  assert.ok(Math.abs(state.accumulatedSavings.callsSaved - 4 * perCall) < 1e-9);
});

test("mixed session credits only direct calls for roundtrip estimates", () => {
  const path = join(HOME, "mixed.jsonl");
  writeFileSync(path, [
    assistant("r1", "claude-sonnet-4-6", {}, [{ id: "direct", name: SEARCH }, { id: "toolu_cc_x", name: SQL }]),
    toolResult("direct"), toolResult("toolu_cc_x"),
  ].join("\n") + "\n");
  updateSessionFromTranscript("mixed", path);
  const state = loadSessionState("mixed");
  assert.equal(state.codeModeCalls, 1);
  assert.equal(state.totalSaverCalls, 2);
  assert.ok(Math.abs(state.accumulatedSavings.callsSaved - (2 / 1.29 - 1)) < 1e-9);
});
