import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PatchValidator, testsExecuted } from "../src/validator/PatchValidator.js";
import type { PatchProposal } from "../src/types.js";

const proposal = (src: string, testBody: string): PatchProposal => ({
  rootCause: "r",
  summary: "s",
  expectedImpact: "e",
  patchedSource: src,
  test: {
    path: "tests/gen.test.ts",
    content: `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { f } from "../src/f.js";\ntest("gen", () => { ${testBody} });\n`,
  },
});

describe("PatchValidator", () => {
  let ws: string;
  before(async () => {
    // Project root == workspace root: the sandbox must not be created inside it.
    ws = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-val-"));
    await fs.mkdir(path.join(ws, "src"));
    await fs.writeFile(path.join(ws, "package.json"), '{"type":"module"}');
    await fs.writeFile(path.join(ws, "src/f.ts"), "export const f = () => 1;\n");
  });
  after(() => fs.rm(ws, { recursive: true, force: true }));

  const run = (p: PatchProposal) => {
    const v = new PatchValidator({ workspaceRoot: ws });
    return v.validate({ incidentId: "test-incident", attempt: 1, projectRoot: ws, targetFile: path.join(ws, "src/f.ts"), proposal: p });
  };

  test("passes when the patched code satisfies the generated test", async () => {
    const r = await run(proposal("export const f = () => 2;\n", "assert.equal(f(), 2);"));
    assert.equal(r.passed, true, r.output);
    assert.equal(testsExecuted(r.output), 1);
  });

  test("tests the patched file, not the original", async () => {
    const r = await run(proposal("export const f = () => 3;\n", "assert.equal(f(), 1);"));
    assert.equal(r.passed, false);
  });

  test("never modifies the workspace", async () => {
    await run(proposal("export const f = () => 2;\n", "assert.equal(f(), 2);"));
    assert.equal(await fs.readFile(path.join(ws, "src/f.ts"), "utf8"), "export const f = () => 1;\n");
    await assert.rejects(fs.access(path.join(ws, "tests/gen.test.ts")));
  });

  test("rejects a run that executed zero tests", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, testCommand: () => [process.execPath, "-e", "console.log('ℹ tests 0')"] });
    const r = await v.validate({ incidentId: "x", attempt: 1, projectRoot: ws, targetFile: path.join(ws, "src/f.ts"), proposal: proposal("export const f = () => 2;\n", "") });
    assert.equal(r.passed, false);
    assert.match(r.output, /executed 0 tests/);
  });

  test("kills runs that exceed the timeout", async () => {
    const v = new PatchValidator({ workspaceRoot: ws, timeoutMs: 300, testCommand: () => [process.execPath, "-e", "setTimeout(() => {}, 10000)"] });
    const r = await v.validate({ incidentId: "x", attempt: 2, projectRoot: ws, targetFile: path.join(ws, "src/f.ts"), proposal: proposal("export const f = () => 2;\n", "") });
    assert.equal(r.timedOut, true);
    assert.equal(r.passed, false);
  });
});

test("testsExecuted reads spec and TAP summaries", () => {
  assert.equal(testsExecuted("ℹ tests 7\nℹ pass 7"), 7);
  assert.equal(testsExecuted("# tests 0"), 0);
  assert.equal(testsExecuted("no summary"), undefined);
});
