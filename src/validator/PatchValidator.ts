/**
 * PatchValidator: proves a proposal works before it is applied.
 *
 * It copies the target's project (nearest package.json, bounded by the
 * workspace) into an isolated sandbox in the OS temp dir, writes
 * the patched file + generated test there, and runs the project's existing
 * tests together with the new one. The real workspace is never touched here.
 */
import { spawn } from "node:child_process";
import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PatchProposal, ValidationResult } from "../types.js";
import {
  judgePerformance,
  median,
  runBenchmark,
  sandboxEnv,
  type BenchmarkCommand,
  type BenchmarkSample,
  type PerformanceCheck,
} from "./Benchmark.js";

export interface ValidatorOptions {
  workspaceRoot: string;
  /** Kill the test run after this long. */
  timeoutMs?: number;
  /** Keep sandboxes on disk for debugging. */
  keepSandbox?: boolean;
  /** Override how tests run. Receives absolute test file paths; returns [command, ...args]. */
  testCommand?: (testFiles: string[]) => [string, ...string[]];
  /** Measures the project's slow path. Without it, no performance gate runs. */
  benchmark?: BenchmarkCommand;
  /** Measurements of the patched code; the median is judged. Default 3. */
  benchmarkRuns?: number;
}

const SKIP_COPY = new Set(["node_modules", ".git", ".tdai", "dist", "coverage"]);
const TEST_FILE = /\.(test|spec)\.(m|c)?(t|j)sx?$/;

/** Default runner: Node's built-in test runner with tsx for TypeScript. */
function defaultTestCommand(testFiles: string[]): [string, ...string[]] {
  // Resolve tsx from TDAI's own install so sandboxes anywhere can load TypeScript.
  const tsx = import.meta.resolve("tsx");
  return [process.execPath, "--import", tsx, "--test", "--test-reporter=spec", ...testFiles];
}

export const DEFAULT_TEST_RUNNER_HINT =
  "Tests run with Node's built-in runner: `node --import tsx --test <files>`. " +
  'Use `import { test } from "node:test"` and `import assert from "node:assert/strict"`. ESM, TypeScript, ' +
  'and relative imports with a ".js" extension (e.g. "../src/orders.js" resolves to orders.ts).';

export class PatchValidator {
  private readonly root: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: ValidatorOptions) {
    this.root = realpathSync(path.resolve(options.workspaceRoot));
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  /** Nearest directory containing package.json (or similar), not above the workspace root. */
  async findProjectRoot(absoluteFile: string): Promise<string> {
    let dir = path.dirname(await fs.realpath(absoluteFile));
    const markers = ["package.json", "pyproject.toml", "go.mod", "Cargo.toml"];
    while (dir.startsWith(this.root)) {
      for (const marker of markers) {
        try {
          await fs.access(path.join(dir, marker));
          return dir;
        } catch {
          /* keep walking */
        }
      }
      if (dir === this.root) break;
      dir = path.dirname(dir);
    }
    return this.root;
  }

  async validate(params: {
    incidentId: string;
    attempt: number;
    projectRoot: string;
    targetFile: string;
    proposal: PatchProposal;
    /** Gate the patch on measured performance (requires a configured benchmark). */
    performance?: { targetMs?: number; baseline?: BenchmarkSample };
  }): Promise<ValidationResult> {
    const { projectRoot, targetFile, proposal } = params;
    // Outside the workspace, so copying a project that *is* the workspace root never recurses into itself.
    const sandbox = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), `tdai-sandbox-${params.incidentId.slice(0, 8)}-${params.attempt}-`)),
    );

    try {
      await copyProject(await fs.realpath(projectRoot), sandbox);

      // Compare real paths on both sides (macOS /var -> /private/var etc.).
      const realProject = await fs.realpath(projectRoot);
      const targetAbs = path.resolve(sandbox, path.relative(realProject, await fs.realpath(targetFile)));
      if (!targetAbs.startsWith(sandbox + path.sep)) throw new Error(`Target file is outside its project: ${targetFile}`);
      await fs.writeFile(targetAbs, proposal.patchedSource, "utf8");

      const testAbs = path.resolve(sandbox, proposal.test.path);
      if (!testAbs.startsWith(sandbox + path.sep)) throw new Error(`Test path escapes sandbox: ${proposal.test.path}`);
      await fs.mkdir(path.dirname(testAbs), { recursive: true });
      await fs.writeFile(testAbs, proposal.test.content, "utf8");

      const existing = (await listFiles(sandbox)).filter((f) => TEST_FILE.test(f) && f !== testAbs);
      const [cmd, ...args] = (this.options.testCommand ?? defaultTestCommand)([...existing, testAbs]);
      const result = await run(cmd, args, sandbox, this.timeoutMs);
      // Functional tests first: a fast but broken patch must never pass.
      if (!result.passed || !params.performance || !this.options.benchmark) return result;

      const performance = await this.measurePatched(sandbox, params.performance);
      result.performance = performance;
      result.passed = performance.passed;
      result.output += `\n[tdai] performance gate ${performance.passed ? "passed" : "FAILED"}: ${performance.reason}`;
      return result;
    } finally {
      if (!this.options.keepSandbox) await fs.rm(sandbox, { recursive: true, force: true });
    }
  }

  get hasBenchmark(): boolean {
    return this.options.benchmark !== undefined;
  }

  /** Benchmarks the unpatched project in a throwaway copy. Throws if the benchmark itself is broken. */
  async measureBaseline(projectRoot: string): Promise<BenchmarkSample> {
    if (!this.options.benchmark) throw new Error("No benchmark configured");
    const sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tdai-baseline-")));
    try {
      await copyProject(await fs.realpath(projectRoot), sandbox);
      return await runBenchmark(this.options.benchmark, sandbox, this.timeoutMs);
    } finally {
      await fs.rm(sandbox, { recursive: true, force: true });
    }
  }

  private async measurePatched(
    sandbox: string,
    perf: { targetMs?: number; baseline?: BenchmarkSample },
  ): Promise<PerformanceCheck> {
    const runs = Math.max(1, this.options.benchmarkRuns ?? 3);
    const samples: BenchmarkSample[] = [];
    try {
      for (let i = 0; i < runs; i++) {
        const s = await runBenchmark(this.options.benchmark!, sandbox, this.timeoutMs);
        samples.push(s);
        if (!s.ok) break; // a crash is a crash; no need to measure it three times
      }
    } catch (err) {
      const after = { ok: false, durationMs: Number.NaN, error: (err as Error).message };
      return { passed: false, reason: `benchmark could not run the patched code: ${after.error}`, targetMs: perf.targetMs, before: perf.baseline, after, runs: samples.length };
    }
    const failed = samples.find((s) => !s.ok);
    const after: BenchmarkSample = failed ?? {
      ok: true,
      durationMs: median(samples.map((s) => s.durationMs)),
      queryCount: samples.at(-1)?.queryCount,
    };
    const verdict = judgePerformance(after, perf.targetMs);
    return { ...verdict, targetMs: perf.targetMs, before: perf.baseline, after, runs: samples.length };
  }
}

async function copyProject(from: string, to: string): Promise<void> {
  await fs.cp(from, to, {
    recursive: true,
    filter: (src) => src === from || !SKIP_COPY.has(path.basename(src)),
  });
  // Reuse the project's installed dependencies instead of copying them.
  try {
    await fs.access(path.join(from, "node_modules"));
    await fs.symlink(path.join(from, "node_modules"), path.join(to, "node_modules"), "junction");
  } catch {
    /* project has no node_modules */
  }
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_COPY.has(e.name)) out.push(...(await listFiles(p)));
    } else out.push(p);
  }
  return out;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<ValidationResult> {
  return new Promise((resolve) => {
    const started = performance.now();
    let output = "";
    let timedOut = false;
    // sandboxEnv drops NODE_TEST_CONTEXT (under `node --test` it would make the child runner
    // silently skip every file and exit 0) and every credential: this runs model-written code.
    const child = spawn(cmd, args, {
      cwd,
      env: sandboxEnv({ NODE_ENV: "test" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > 200_000) output = output.slice(-200_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ passed: false, exitCode: null, timedOut, output: `${output}\n${String(err)}`, durationMs: performance.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // A green run that executed nothing proves nothing.
      const ran = testsExecuted(output);
      const passed = code === 0 && !timedOut && ran !== 0;
      if (code === 0 && ran === 0) output += "\n[tdai] validation rejected: the test run executed 0 tests";
      resolve({ passed, exitCode: code, timedOut, output, durationMs: performance.now() - started });
    });
  });
}

/** Number of tests reported by node:test (spec or TAP reporter); undefined if unknown. */
export function testsExecuted(output: string): number | undefined {
  const m = /^(?:ℹ|#) tests (\d+)/m.exec(output);
  return m ? Number(m[1]) : undefined;
}
