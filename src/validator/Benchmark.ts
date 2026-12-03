/**
 * Benchmark: deterministic performance proof for a patch.
 *
 * A project exposes one command that exercises the slow code path and prints a
 * JSON object on stdout with at least `durationMs` (and ideally `ok` and
 * `queryCount`). TDAI runs it against the unpatched code (baseline) and against
 * the patched sandbox, and only accepts a patch whose measured latency meets the
 * alert's target. The model's own test is no longer the only evidence.
 */
import { spawn } from "node:child_process";

export interface BenchmarkSample {
  ok: boolean;
  durationMs: number;
  queryCount?: number;
  error?: string;
}

/** Builds the argv that benchmarks the project in `projectDir` (also the working directory). */
export type BenchmarkCommand = (projectDir: string) => [string, ...string[]];

export interface PerformanceCheck {
  passed: boolean;
  reason: string;
  targetMs?: number;
  before?: BenchmarkSample;
  /** Median of `runs` measurements of the patched code. */
  after: BenchmarkSample;
  runs: number;
}

/** Runs a free-form shell command, e.g. from TDAI_BENCHMARK. */
export function shellBenchmark(command: string): BenchmarkCommand {
  return () => ["/bin/sh", "-c", command];
}

/** Reads the last JSON object the benchmark printed. */
export function parseBenchmarkOutput(stdout: string): BenchmarkSample {
  const candidates = [stdout.trim(), ...stdout.trim().split("\n").reverse()];
  for (const text of candidates) {
    if (!text.startsWith("{")) continue;
    try {
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (typeof raw.durationMs !== "number" || !Number.isFinite(raw.durationMs)) continue;
      const err = raw.error as { message?: string } | string | undefined;
      return {
        ok: raw.ok !== false,
        durationMs: raw.durationMs,
        queryCount: typeof raw.queryCount === "number" ? raw.queryCount : undefined,
        error: typeof err === "string" ? err : err?.message,
      };
    } catch {
      /* not JSON, keep looking */
    }
  }
  throw new Error(`Benchmark printed no JSON object with a numeric durationMs. Output: ${stdout.slice(-500) || "(empty)"}`);
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The gate itself: clean run, and latency within the target when the alert sets one. */
export function judgePerformance(after: BenchmarkSample, targetMs?: number): { passed: boolean; reason: string } {
  if (!after.ok) return { passed: false, reason: `benchmark reported an error on the patched code: ${after.error ?? "unknown error"}` };
  const ms = Math.round(after.durationMs);
  if (targetMs === undefined) return { passed: true, reason: `benchmark ran cleanly (${ms} ms); the alert sets no latency target` };
  return after.durationMs <= targetMs
    ? { passed: true, reason: `${ms} ms meets the target of ≤ ${Math.round(targetMs)} ms` }
    : { passed: false, reason: `${ms} ms misses the target of ≤ ${Math.round(targetMs)} ms` };
}

/** Environment for code the model wrote: no credentials, no inherited test-runner state. */
export function sandboxEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "NODE_TEST_CONTEXT" || k === "NODE_OPTIONS") continue;
    if (/^(ANTHROPIC_|GITHUB_TOKEN$|GH_TOKEN$|TDAI_TOKEN$)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, FORCE_COLOR: "0", NO_COLOR: "1", ...extra };
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function exec(cmd: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (c: Buffer) => (stdout = (stdout + c.toString("utf8")).slice(-200_000)));
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-200_000)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${String(err)}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** One benchmark run in `projectDir`. Throws when the command itself is broken. */
export async function runBenchmark(command: BenchmarkCommand, projectDir: string, timeoutMs: number): Promise<BenchmarkSample> {
  const [cmd, ...args] = command(projectDir);
  const r = await exec(cmd, args, projectDir, timeoutMs, sandboxEnv({ NODE_ENV: "production", TDAI_PROJECT_DIR: projectDir }));
  if (r.timedOut) return { ok: false, durationMs: timeoutMs, error: `benchmark timed out after ${timeoutMs} ms` };
  try {
    const sample = parseBenchmarkOutput(r.stdout);
    return r.code === 0 ? sample : { ...sample, ok: false, error: sample.error ?? `benchmark exited with code ${r.code}` };
  } catch (err) {
    throw new Error(`${(err as Error).message}${r.stderr ? `\nstderr: ${r.stderr.slice(-1500)}` : ""}`);
  }
}
