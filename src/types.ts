/** Shared domain types for the TDAI pipeline. */
import type { BenchmarkSample, PerformanceCheck } from "./validator/Benchmark.js";

export type { BenchmarkSample, PerformanceCheck };

export type AlertSource = "grafana" | "prometheus" | "datadog" | "generic";
export type AlertKind = "exception" | "slow_query" | "high_latency";
export type AlertSeverity = "critical" | "warning" | "info";

/** A vendor-neutral alert. Every adapter in AlertParser produces this shape. */
export interface NormalizedAlert {
  id: string;
  /** Stable key used to deduplicate repeated firings of the same problem. */
  fingerprint: string;
  source: AlertSource;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  message: string;
  service?: string;
  stackTrace?: string;
  /** File path as reported by the telemetry system (often a container path). */
  filePath?: string;
  line?: number;
  query?: string;
  /** How many times the query ran inside one request (N+1 detection). */
  queryCount?: number;
  /** Observed latency in milliseconds (p95, query time, ...). */
  observedMs?: number;
  /** Target / SLO latency in milliseconds. */
  targetMs?: number;
  labels: Record<string, string>;
  receivedAt: string;
}

export interface StackFrame {
  file: string;
  line?: number;
  column?: number;
  fn?: string;
}

export interface CodeLocation {
  absolutePath: string;
  /** Path relative to the workspace root, always with forward slashes. */
  relativePath: string;
  line?: number;
  /** How the path was resolved, from most to least certain. */
  strategy: "exact" | "mapped" | "workspace-relative" | "suffix";
  frame?: StackFrame;
}

export interface SourceFile {
  relativePath: string;
  content: string;
}

export interface GeneratedTest {
  /** Path relative to the project root of the patched file, e.g. tests/foo.perf.test.ts */
  path: string;
  content: string;
}

export interface PatchProposal {
  rootCause: string;
  summary: string;
  patchedSource: string;
  test: GeneratedTest;
  expectedImpact: string;
}

export interface ValidationResult {
  passed: boolean;
  durationMs: number;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Set when a benchmark ran after the functional tests passed. */
  performance?: PerformanceCheck;
}

export type IncidentStatus =
  | "received"
  | "locating"
  | "patching"
  | "validating"
  | "applied"
  | "failed"
  | "skipped";

export interface PreparedPullRequest {
  branch: string;
  title: string;
  body: string;
  diff: string;
  directory: string;
  files: string[];
  /** Set by GitHubPublisher when --publish was used. */
  publication?: PublishResult;
}

export interface PublishResult {
  /** The PR exists on GitHub. */
  published: boolean;
  /** The branch was pushed to origin. */
  pushed: boolean;
  url?: string;
  /** What happened, or exactly which commands the user still has to run. */
  message: string;
  commands: string[];
}

export interface Incident {
  id: string;
  alert: NormalizedAlert;
  status: IncidentStatus;
  createdAt: string;
  updatedAt: string;
  location?: CodeLocation;
  /** Benchmark of the unpatched code, when a benchmark is configured. */
  baseline?: BenchmarkSample;
  attempts: Array<{ attempt: number; proposal?: PatchProposal; validation?: ValidationResult; error?: string }>;
  pullRequest?: PreparedPullRequest;
  error?: string;
  events: Array<{ at: string; message: string }>;
}
