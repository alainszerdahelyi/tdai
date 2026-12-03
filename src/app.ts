/** Composition root: wires the components together from a plain config object. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentBridge, AnthropicPatchClient, ReplayPatchClient, type PatchModelClient } from "./patcher/AgentBridge.js";
import { CodeLocator, parsePathMappings, type PathMapping } from "./locator/CodeLocator.js";
import { RemediationPipeline } from "./pipeline/RemediationPipeline.js";
import { GitHubPublisher } from "./pr/GitHubPublisher.js";
import { PullRequestPreparer } from "./pr/PullRequestPreparer.js";
import { createAlertWebhook, type AlertWebhookServer } from "./telemetry/AlertParser.js";
import { createLogger, type Logger } from "./util/logger.js";
import { shellBenchmark, type BenchmarkCommand } from "./validator/Benchmark.js";
import { PatchValidator } from "./validator/PatchValidator.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export type LlmMode = "anthropic" | "replay";

export interface TdaiConfig {
  workspaceRoot: string;
  pathMappings?: PathMapping[];
  llm?: LlmMode;
  model?: string;
  replayDir?: string;
  maxAttempts?: number;
  dryRun?: boolean;
  authToken?: string;
  keepSandbox?: boolean;
  /**
   * Measures the project's slow path in the sandbox (prints JSON with durationMs).
   * Required for alerts that carry a latency target. A string runs through /bin/sh
   * with the sandboxed project as working directory.
   */
  benchmark?: BenchmarkCommand | string;
  /** Benchmark runs of the patched code; the median is judged. */
  benchmarkRuns?: number;
  /** Push the branch and open a GitHub PR after a successful fix. */
  publish?: boolean;
  logger?: Logger;
  /** Inject a custom model client (tests). Overrides `llm`. */
  modelClient?: PatchModelClient;
}

export interface Tdai {
  pipeline: RemediationPipeline;
  webhook: AlertWebhookServer;
  modelClient: PatchModelClient;
}

/** Live Claude when credentials are present, otherwise the recorded replay. */
export function detectLlmMode(env: NodeJS.ProcessEnv = process.env): LlmMode {
  const explicit = env.TDAI_LLM?.toLowerCase();
  if (explicit === "anthropic" || explicit === "replay") return explicit;
  return env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_PROFILE ? "anthropic" : "replay";
}

/** The mock-app's profiler as a benchmark. `latencyMs` shortens the simulated DB round trip (tests). */
export function mockAppBenchmark(opts: { latencyMs?: number } = {}): BenchmarkCommand {
  const tsx = import.meta.resolve("tsx");
  const script = path.join(PACKAGE_ROOT, "scripts", "profile-mock-app.ts");
  return (dir) => [process.execPath, "--import", tsx, script, dir, ...(opts.latencyMs !== undefined ? [String(opts.latencyMs)] : [])];
}

export function createTdai(config: TdaiConfig): Tdai {
  const logger = config.logger ?? createLogger("tdai");
  const workspaceRoot = path.resolve(config.workspaceRoot);

  const modelClient =
    config.modelClient ??
    ((config.llm ?? detectLlmMode()) === "anthropic"
      ? new AnthropicPatchClient({ model: config.model })
      : new ReplayPatchClient(config.replayDir ?? path.join(PACKAGE_ROOT, "examples", "replays")));

  const pipeline = new RemediationPipeline({
    workspaceRoot,
    locator: new CodeLocator({ workspaceRoot, pathMappings: config.pathMappings }),
    bridge: new AgentBridge(modelClient),
    validator: new PatchValidator({
      workspaceRoot,
      keepSandbox: config.keepSandbox,
      benchmark: typeof config.benchmark === "string" ? shellBenchmark(config.benchmark) : config.benchmark,
      benchmarkRuns: config.benchmarkRuns,
    }),
    prPreparer: new PullRequestPreparer(workspaceRoot),
    publisher: config.publish ? new GitHubPublisher({ workspaceRoot }) : undefined,
    maxAttempts: config.maxAttempts,
    dryRun: config.dryRun,
    logger,
  });

  const webhook = createAlertWebhook({
    onAlert: (alert) => pipeline.submit(alert),
    getIncident: (id) => pipeline.getIncident(id),
    authToken: config.authToken,
    logger: config.logger ?? createLogger("webhook"),
  });

  return { pipeline, webhook, modelClient };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): TdaiConfig {
  return {
    workspaceRoot: env.TDAI_WORKSPACE ?? process.cwd(),
    pathMappings: parsePathMappings(env.TDAI_PATH_MAP ?? "/app=mock-app"),
    llm: detectLlmMode(env),
    model: env.TDAI_MODEL,
    replayDir: env.TDAI_REPLAY_DIR,
    maxAttempts: env.TDAI_MAX_ATTEMPTS ? Number(env.TDAI_MAX_ATTEMPTS) : undefined,
    dryRun: env.TDAI_DRY_RUN === "1",
    authToken: env.TDAI_TOKEN,
    keepSandbox: env.TDAI_KEEP_SANDBOX === "1",
    // Without TDAI_BENCHMARK, the bundled demo (no TDAI_WORKSPACE) benchmarks the mock-app.
    benchmark: env.TDAI_BENCHMARK || (env.TDAI_WORKSPACE ? undefined : mockAppBenchmark()),
    benchmarkRuns: env.TDAI_BENCHMARK_RUNS ? Number(env.TDAI_BENCHMARK_RUNS) : undefined,
    publish: env.TDAI_PUBLISH === "1",
  };
}
