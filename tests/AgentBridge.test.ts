import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentBridge,
  AgentBridgeError,
  ReplayPatchClient,
  buildPatchPrompt,
  checkProposal,
  type PatchModelClient,
  type PatchRequest,
} from "../src/patcher/AgentBridge.js";
import { parseAlertPayload } from "../src/telemetry/AlertParser.js";
import type { PatchProposal } from "../src/types.js";

const source = `export function slow() {\n  for (const x of xs) {\n    db.query(x);\n  }\n}\n`;

const request: PatchRequest = {
  alert: parseAlertPayload({
    message: "N+1 in slow()",
    query: "SELECT * FROM t WHERE id = ?",
    query_count: 200,
    observed_ms: 3100,
    target_ms: 200,
    stackTrace: "at slow (/app/src/a.js:3:5)",
  })[0]!,
  location: { absolutePath: "/ws/app/src/a.ts", relativePath: "app/src/a.ts", line: 3, strategy: "mapped" },
  projectRelativePath: "src/a.ts",
  source,
  relatedFiles: [{ relativePath: "app/src/db.ts", content: "export const db = {}" }],
  testRunnerHint: "node --test",
};

const good: PatchProposal = {
  rootCause: "N+1",
  summary: "Batch the lookup",
  patchedSource: "export function slow() { db.queryMany(xs); }\n",
  test: { path: "./tests/a.tdai.test.ts", content: "import 'node:test';" },
  expectedImpact: "200 -> 1 queries",
};

describe("buildPatchPrompt", () => {
  test("packages telemetry, numbered source with the hot line, related files and runner", () => {
    const { system, user } = buildPatchPrompt(request);
    assert.match(system, /smallest correct change/);
    assert.match(user, /Query: SELECT \* FROM t WHERE id = \?/);
    assert.match(user, /Executions of this query per request: 200/);
    assert.match(user, /Observed latency: 3100 ms/);
    assert.match(user, /Performance target: <= 200 ms/);
    assert.match(user, />> {3}3 \| {5}db\.query\(x\);/);
    assert.match(user, /<related_file path="app\/src\/db.ts">/);
    assert.match(user, /<test_runner>node --test<\/test_runner>/);
    assert.doesNotMatch(user, /previous_attempt_failed/);
  });

  test("includes the failure log on retries", () => {
    const { user } = buildPatchPrompt({ ...request, previousAttempt: { proposal: good, failureLog: "AssertionError: expected <= 2" } });
    assert.match(user, /previous_attempt_failed/);
    assert.match(user, /AssertionError: expected <= 2/);
  });
});

describe("checkProposal", () => {
  test("accepts a good proposal and normalizes the test path", () => {
    assert.equal(checkProposal(good, source).test.path, "tests/a.tdai.test.ts");
  });

  const bad: Array<[string, Partial<PatchProposal>]> = [
    ["unchanged file", { patchedSource: source }],
    ["empty file", { patchedSource: "  " }],
    ["diff instead of file", { patchedSource: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@" }],
    ["path traversal", { test: { path: "../../etc/evil.test.ts", content: "x" } }],
    ["absolute path", { test: { path: "/tmp/a.test.ts", content: "x" } }],
    ["non-test file", { test: { path: "src/a.ts", content: "x" } }],
    ["empty test", { test: { path: "tests/a.test.ts", content: " " } }],
  ];
  for (const [name, override] of bad) {
    test(`rejects ${name}`, () => {
      assert.throws(() => checkProposal({ ...good, ...override }, source), AgentBridgeError);
    });
  }

  test("rebases a workspace-relative test path onto the project root", () => {
    const ws = { ...good, test: { ...good.test, path: "app/tests/a.tdai.test.ts" } };
    assert.equal(checkProposal(ws, source, "app").test.path, "tests/a.tdai.test.ts");
    // Only a leading project prefix is stripped.
    const other = { ...good, test: { ...good.test, path: "tests/app/a.tdai.test.ts" } };
    assert.equal(checkProposal(other, source, "app").test.path, "tests/app/a.tdai.test.ts");
  });

  test("rejects schema violations", () => {
    assert.throws(() => checkProposal({ ...good, test: undefined } as unknown as PatchProposal, source));
  });
});

test("AgentBridge rebases a test path the model wrote relative to the workspace", async () => {
  const client: PatchModelClient = {
    name: "fake",
    async generate() {
      return { ...good, test: { ...good.test, path: "app/tests/a.tdai.test.ts" } };
    },
  };
  const proposal = await new AgentBridge(client).proposePatch(request);
  assert.equal(proposal.test.path, "tests/a.tdai.test.ts");
});

test("the prompt states which root the test path is relative to", () => {
  const { user } = buildPatchPrompt(request);
  assert.match(user, /test\.path.*relative to the project root/i);
});

test("AgentBridge passes the built prompt to the client and validates the result", async () => {
  let seen: string | undefined;
  const client: PatchModelClient = {
    name: "fake",
    async generate(prompt) {
      seen = prompt.user;
      return good;
    },
  };
  const bridge = new AgentBridge(client);
  const proposal = await bridge.proposePatch(request);
  assert.equal(proposal.summary, "Batch the lookup");
  assert.match(seen ?? "", /telemetry_alert/);
  assert.equal(bridge.clientName, "fake");

  const lazy = new AgentBridge({ name: "lazy", generate: async () => ({ ...good, patchedSource: source }) });
  await assert.rejects(lazy.proposePatch(request), /unchanged/);
});

test("ReplayPatchClient loads recordings by workspace path and errors clearly when missing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-replay-"));
  await fs.writeFile(path.join(dir, ReplayPatchClient.recordingName("app/src/a.ts")), JSON.stringify(good));
  const client = new ReplayPatchClient(dir);
  assert.equal((await client.generate({ system: "", user: "" }, request)).summary, good.summary);
  await assert.rejects(
    client.generate({ system: "", user: "" }, { ...request, location: { ...request.location, relativePath: "other.ts" } }),
    /No replay recording/,
  );
  await fs.rm(dir, { recursive: true, force: true });
});
