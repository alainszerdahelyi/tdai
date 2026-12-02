import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodeLocator, isApplicationFrame, parsePathMappings, parseStackTrace } from "../src/locator/CodeLocator.js";
import { parseAlertPayload } from "../src/telemetry/AlertParser.js";

describe("parseStackTrace", () => {
  test("V8 frames with and without function names, file URLs, async", () => {
    const frames = parseStackTrace(`TypeError: Cannot read properties of undefined (reading 'name')
    at getOrderSummaries (/app/src/orders.js:27:30)
    at async Server.<anonymous> (file:///app/src/server.js:10:5)
    at /app/src/index.js:3:1
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`);
    assert.deepEqual(frames[0], { fn: "getOrderSummaries", file: "/app/src/orders.js", line: 27, column: 30 });
    assert.equal(frames[1]?.file, "file:///app/src/server.js");
    assert.equal(frames[1]?.fn, "Server.<anonymous>");
    assert.equal(frames[2]?.file, "/app/src/index.js");
    assert.equal(frames[2]?.fn, undefined);
    assert.equal(isApplicationFrame(frames[3]!), false);
  });

  test("Python tracebacks, innermost frame first", () => {
    const frames = parseStackTrace(`Traceback (most recent call last):
  File "/srv/app/main.py", line 10, in handler
  File "/srv/app/orders.py", line 42, in get_orders
KeyError: 'name'`);
    assert.equal(frames[0]?.file, "/srv/app/orders.py");
    assert.equal(frames[0]?.line, 42);
    assert.equal(frames[0]?.fn, "get_orders");
  });

  test("skips dependency frames", () => {
    assert.equal(isApplicationFrame({ file: "/app/node_modules/pg/lib/client.js" }), false);
    assert.equal(isApplicationFrame({ file: "/usr/lib/python3.12/site-packages/x.py" }), false);
    assert.equal(isApplicationFrame({ file: "/app/src/a.ts" }), true);
  });
});

test("parsePathMappings", () => {
  assert.deepEqual(parsePathMappings("/app=mock-app, /srv = svc ,bad"), [
    { from: "/app", to: "mock-app" },
    { from: "/srv", to: "svc" },
  ]);
  assert.deepEqual(parsePathMappings(undefined), []);
});

describe("CodeLocator", () => {
  let root: string;

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-locator-"));
    const files = [
      "mock-app/src/orders.ts",
      "mock-app/src/db.ts",
      "services/billing/src/index.ts",
      "services/shipping/src/index.ts",
      "node_modules/pg/lib/client.js",
    ];
    for (const f of files) {
      await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await fs.writeFile(path.join(root, f), f.endsWith("orders.ts") ? 'import { x } from "./db.js";\n' : "export const x = 1;\n");
    }
    await fs.writeFile(path.join(os.tmpdir(), "tdai-outside.ts"), "secret");
  });
  after(() => fs.rm(root, { recursive: true, force: true }));

  const alertWith = (stackTrace: string, file?: string) => parseAlertPayload({ message: "x", stackTrace, file })[0]!;

  test("maps container paths via prefix mapping and .js -> .ts", async () => {
    const locator = new CodeLocator({ workspaceRoot: root, pathMappings: [{ from: "/app", to: "mock-app" }] });
    const loc = await locator.locate(alertWith("at getOrderSummaries (/app/src/orders.js:23:33)"));
    assert.equal(loc?.relativePath, "mock-app/src/orders.ts");
    assert.equal(loc?.line, 23);
    assert.equal(loc?.strategy, "mapped");
  });

  test("falls back to suffix matching without mappings", async () => {
    const locator = new CodeLocator({ workspaceRoot: root });
    const loc = await locator.locate(alertWith("at f (/opt/build/mock-app/src/orders.js:5:1)"));
    assert.equal(loc?.relativePath, "mock-app/src/orders.ts");
    assert.equal(loc?.strategy, "suffix");
  });

  test("prefers the explicit file attribute over stack frames", async () => {
    const locator = new CodeLocator({ workspaceRoot: root });
    const loc = await locator.locate(alertWith("at f (/x/services/billing/src/index.js:1:1)", "mock-app/src/db.ts"));
    assert.equal(loc?.relativePath, "mock-app/src/db.ts");
    assert.equal(loc?.strategy, "workspace-relative");
  });

  test("disambiguates same-named files by longer suffix, refuses bare ambiguous names", async () => {
    const locator = new CodeLocator({ workspaceRoot: root });
    const loc = await locator.resolvePath("/deploy/shipping/src/index.js");
    assert.equal(loc?.relativePath, "services/shipping/src/index.ts");
    assert.equal(await locator.resolvePath("index.js"), undefined);
  });

  test("skips node_modules frames and finds the first app frame", async () => {
    const locator = new CodeLocator({ workspaceRoot: root, pathMappings: [{ from: "/app", to: "mock-app" }] });
    const loc = await locator.locate(
      alertWith(`Error: timeout
    at Client.query (/app/node_modules/pg/lib/client.js:10:1)
    at getOrderSummaries (/app/src/orders.js:23:33)`),
    );
    assert.equal(loc?.relativePath, "mock-app/src/orders.ts");
  });

  test("never resolves outside the workspace", async () => {
    const locator = new CodeLocator({ workspaceRoot: root, pathMappings: [{ from: "/app", to: "../" }] });
    assert.equal(await locator.resolvePath(path.join(os.tmpdir(), "tdai-outside.ts")), undefined);
    assert.equal(await locator.resolvePath("../tdai-outside.ts"), undefined);
    assert.equal(await locator.resolvePath("/app/tdai-outside.ts"), undefined);
  });

  test("returns undefined when nothing matches", async () => {
    const locator = new CodeLocator({ workspaceRoot: root });
    assert.equal(await locator.locate(alertWith("at f (/nowhere/unknown_file.go:1)")), undefined);
  });

  test("readContext includes relative imports", async () => {
    const locator = new CodeLocator({ workspaceRoot: root });
    const loc = (await locator.resolvePath("mock-app/src/orders.ts"))!;
    const ctx = await locator.readContext({ ...loc });
    assert.deepEqual(ctx.related.map((r) => r.relativePath), ["mock-app/src/db.ts"]);
  });
});
