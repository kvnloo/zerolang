import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs } from "../src/host/cli.ts";
import { DEFAULT_LIMITS, LIMIT_CEILING } from "../src/host/guest-exec.ts";
import type { CaseLimits } from "../src/host/runner.ts";
import { runCli } from "./harness.ts";

const MIB = 1024 * 1024;

function withCases<T>(item: object, limits: CaseLimits | null, fn: (path: string) => T, count: number = 1): T {
  const dir = mkdtempSync(join(tmpdir(), "zerolang-case-limits-"));
  try {
    const path = join(dir, "tests.json");
    writeFileSync(path, JSON.stringify({ cases: Array(count).fill(limits === null ? item : { ...item, limits }) }));
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---- wall_ms, on the built-in AArch64 emulator ------------------------- */

// 4096 input bytes take this leaf about 1 ms in the compiled emulator and longer under Node,
// so one run can finish inside a 1 ms limit. Sixteen fit the --cases size cap, and all of them
// finishing that fast is not expected. A native AArch64 Linux host runs the leaf directly, so
// these are skipped there.
const BATCH = 16;
const EMULATED = { skip: process.platform === "linux" && process.arch === "arm64" };

function runWall(limits: CaseLimits | null, extra: readonly string[] = []) {
  const item = { name: "full", stdin_hex: "0a".repeat(4096), stdout: "4096\n", exit: 0 };
  return withCases(item, limits, (cases) => {
    const res = runCli([
      "run-leaf", "--target", "linux-aarch64", "--file", "test/fixtures/arm64/count-newlines.hex",
      "--cases", cases, "--no-compact", ...extra,
    ]);
    const report = JSON.parse(res.stdout) as { results: { outcome: string }[] };
    const outcomes = report.results.map((one) => one.outcome);
    return { status: res.status, cases: outcomes.length, timedOut: outcomes.includes("timeout") };
  }, BATCH);
}

const FINISHED = { status: 0, cases: BATCH, timedOut: false };
const TIMED_OUT = { status: 1, cases: BATCH, timedOut: true };

test("control: --cases entries without limits pass under the default wall clock", EMULATED, () => {
  assert.deepEqual(runWall(null), FINISHED);
});

test("control: --timeout-ms 1 stops the same cases", EMULATED, () => {
  assert.deepEqual(runWall(null, ["--timeout-ms", "1"]), TIMED_OUT);
});

test("run-leaf --cases honours a case's limits.wall_ms", EMULATED, () => {
  assert.deepEqual(runWall({ wall_ms: 1 }), TIMED_OUT);
});

test("a case's wall_ms does not raise --timeout-ms", EMULATED, () => {
  assert.deepEqual(runWall({ wall_ms: 2000 }, ["--timeout-ms", "1"]), TIMED_OUT);
});

/* ---- rss_bytes, on the native helper ----------------------------------- */

// The helper needs a cgroup only when --max-virtual-bytes exceeds the memory limit, and it
// refuses the run when the named cgroup root does not exist. That makes the memory limit a
// case ran under visible without a leaf that allocates.
const NATIVE_X64 = { skip: process.platform !== "linux" || process.arch !== "x64" };

function runRss(virtualBytes: number, limits: CaseLimits | null, extra: readonly string[] = []) {
  const item = { name: "ab", stdin_hex: "616200", stdout: "2\n", exit: 0 };
  return withCases(item, limits, (cases) => {
    const res = runCli([
      "run-leaf", "--file", "catalog/core/strlen@0.0.0/x86_64/code.hex", "--cases", cases, "--no-compact",
      "--max-virtual-bytes", String(virtualBytes), "--cgroup-root", "/nonexistent-zerolang-cgroup", ...extra,
    ]);
    const error = res.stderr === "" ? "" : (JSON.parse(res.stderr) as { error: string }).error;
    return { status: res.status, error };
  });
}

const RAN = { status: 0, error: "" };
const REFUSED = { status: 2, error: "memory-boundary-unavailable" };

test("control: the default memory limit covers 8 MiB and not 32 MiB", NATIVE_X64, () => {
  assert.deepEqual(runRss(8 * MIB, null), RAN);
  assert.deepEqual(runRss(32 * MIB, null), REFUSED);
});

test("control: --rss-bytes moves that line for the same case", NATIVE_X64, () => {
  assert.deepEqual(runRss(8 * MIB, null, ["--rss-bytes", String(4 * MIB)]), REFUSED);
  assert.deepEqual(runRss(32 * MIB, null, ["--rss-bytes", String(32 * MIB)]), RAN);
});

test("run-leaf --cases honours a lower limits.rss_bytes", NATIVE_X64, () => {
  assert.deepEqual(runRss(8 * MIB, { rss_bytes: 4 * MIB }), REFUSED);
});

test("run-leaf --cases honours a higher limits.rss_bytes, as project tests do", NATIVE_X64, () => {
  assert.deepEqual(runRss(32 * MIB, { rss_bytes: 32 * MIB }), RAN);
});

test("a case's rss_bytes does not raise --rss-bytes", NATIVE_X64, () => {
  assert.deepEqual(runRss(32 * MIB, { rss_bytes: 32 * MIB }, ["--rss-bytes", String(16 * MIB)]), REFUSED);
});

/* ---- how the two sources combine ---------------------------------------- */

function caseLimits(limits: CaseLimits | null, extra: readonly string[] = []) {
  const item = { name: "x", stdin_hex: "", stdout: "0\n", exit: 0 };
  return withCases(item, limits, (cases) => {
    // Flags come last to show that their position does not matter.
    const reply = parseArgs(["run-leaf", "--code-hex", "31c0c3", "--cases", cases, ...extra]);
    const got = reply.options?.cases[0]?.limits;
    return [got?.timeoutMs, got?.cpuMs, got?.rssBytes];
  });
}

test("case limits follow limitsFor and stay under the ceiling and the command line", () => {
  const { timeoutMs, cpuMs, rssBytes } = DEFAULT_LIMITS;
  assert.deepEqual(caseLimits(null), [timeoutMs, cpuMs, rssBytes]);
  assert.deepEqual(caseLimits({ wall_ms: 5000 }), [5000, 5000, rssBytes]);
  assert.deepEqual(caseLimits({ wall_ms: 1e12, rss_bytes: 1e12 }), [
    LIMIT_CEILING.timeoutMs, LIMIT_CEILING.cpuMs, LIMIT_CEILING.rssBytes,
  ]);
  // A flag still sets the limit for a case that names none, and caps one that does.
  assert.deepEqual(caseLimits(null, ["--timeout-ms", "9000"]), [9000, cpuMs, rssBytes]);
  assert.deepEqual(caseLimits({ wall_ms: 5000 }, ["--timeout-ms", "3000"])[0], 3000);
  assert.deepEqual(caseLimits({ wall_ms: 100 }, ["--timeout-ms", "3000"])[0], 100);
  // A case has no CPU limit of its own, so --cpu-ms stands.
  assert.deepEqual(caseLimits({ wall_ms: 5000 }, ["--cpu-ms", "300"]), [5000, 300, rssBytes]);
});
