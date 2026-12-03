import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { judgePerformance, median, parseBenchmarkOutput, sandboxEnv, shellBenchmark } from "../src/validator/Benchmark.js";
import { PatchValidator } from "../src/validator/PatchValidator.js";
import type { PatchProposal } from "../src/types.js";

describe("benchmark helpers", () => {
  test("parseBenchmarkOutput reads the last JSON line and ignores log noise", () => {
    const out = 'warming up\n{"ok":true,"durationMs":3288,"queryCount":201}\n';
    assert.deepEqual(parseBenchmarkOutput(out), { ok: true, durationMs: 3288, queryCount: 201, error: undefined });
    assert.equal(parseBenchmarkOutput('{"ok":false,"durationMs":4,"error":{"message":"boom"}}').error, "boom");
    assert.throws(() => parseBenchmarkOutput("no json here"), /durationMs/);
    assert.throws(() => parseBenchmarkOutput('{"durationMs":"fast"}'), /durationMs/);
  });

  test("median is robust against one outlier", () => {
    assert.equal(median([30, 900, 31]), 31);
    assert.equal(median([10, 20]), 15);
  });

  test("judgePerformance gates on the target and on errors", () => {
    assert.equal(judgePerformance({ ok: true, durationMs: 200 }, 200).passed, true);
    assert.equal(judgePerformance({ ok: true, durationMs: 201 }, 200).passed, false);
    assert.match(judgePerformance({ ok: true, durationMs: 201 }, 200).reason, /201 ms misses the target of ≤ 200 ms/);
    assert.equal(judgePerformance({ ok: false, durationMs: 5, error: "TypeError" }, 200).passed, false);
    assert.equal(judgePerformance({ ok: true, durationMs: 9_999 }).passed, true, "no target: only a clean run is required");
  });

  test("sandboxEnv strips credentials and test-runner state", () => {
    const saved = { ...process.env };
    Object.assign(process.env, { ANTHROPIC_API_KEY: "sk-secret", GITHUB_TOKEN: "ghp-secret", NODE_TEST_CONTEXT: "child" });
    try {
      const env = sandboxEnv({ NODE_ENV: "test" });
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.NODE_TEST_CONTEXT, undefined);
      assert.equal(env.NODE_ENV, "test");
      assert.ok(env.PATH);
    } finally {
      process.env = saved;
    }
  });
});

describe("PatchValidator performance gate", () => {
  let ws: string;
  before(async () => {
    ws = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-bench-"));
    await fs.mkdir(path.join(ws, "src"));
    await fs.writeFile(path.join(ws, "package.json"), '{"type":"module"}');
    await fs.writeFile(path.join(ws, "src/f.ts"), "export const f = () => 1; // slow\n");
  });
  after(() => fs.rm(ws, { recursive: true, force: true }));

  // Deterministic stand-in for a real benchmark: "slow" in the source costs 500 ms.
  const benchmark = shellBenchmark(
    `if grep -q slow src/f.ts; then echo '{"ok":true,"durationMs":500}'; else echo '{"ok":true,"durationMs":5}'; fi`,
  );
  const proposal = (src: string, testBody = "assert.equal(f(), 1);"): PatchProposal => ({
    rootCause: "r",
    summary: "s",
    expectedImpact: "e",
    patchedSource: src,
    test: {
      path: "tests/gen.test.ts",
      content: `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { f } from "../src/f.js";\ntest("gen", () => { ${testBody} });\n`,
    },
  });
  const validate = (v: PatchValidator, p: PatchProposal, targetMs?: number) =>
    v.validate({ incidentId: "bench", attempt: 1, projectRoot: ws, targetFile: path.join(ws, "src/f.ts"), proposal: p, performance: { targetMs } });

  test("measures the baseline on a copy, never in the workspace", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, benchmark });
    const baseline = await v.measureBaseline(ws);
    assert.deepEqual(baseline, { ok: true, durationMs: 500, queryCount: undefined, error: undefined });
  });

  test("passes only when tests pass and the measured median meets the target", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, benchmark });
    const fast = await validate(v, proposal("export const f = () => 1; // fast\n"), 200);
    assert.equal(fast.passed, true, fast.output);
    assert.equal(fast.performance?.after.durationMs, 5);
    assert.equal(fast.performance?.runs, 3);

    const slow = await validate(v, proposal("export const f = () => 1; // still slow\n"), 200);
    assert.equal(slow.exitCode, 0);
    assert.equal(slow.passed, false);
    assert.match(slow.output, /performance gate FAILED: 500 ms misses the target of ≤ 200 ms/);
  });

  test("a fast patch that breaks the tests never reaches the benchmark", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, benchmark });
    const r = await validate(v, proposal("export const f = () => 2; // fast\n"), 200);
    assert.equal(r.passed, false);
    assert.equal(r.performance, undefined);
  });

  test("a broken benchmark fails the gate with a readable reason", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, benchmark: shellBenchmark("echo nope") });
    const r = await validate(v, proposal("export const f = () => 1; // fast\n"), 200);
    assert.equal(r.passed, false);
    assert.match(r.output, /benchmark could not run the patched code: .*durationMs/);
  });

  test("model-written tests cannot read the API key", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-must-not-leak";
    try {
      const v = new PatchValidator({ workspaceRoot: ws });
      const r = await validate(v, proposal("export const f = () => 1; // fast\n", "assert.equal(process.env.ANTHROPIC_API_KEY, undefined);"));
      assert.equal(r.passed, true, r.output);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});
