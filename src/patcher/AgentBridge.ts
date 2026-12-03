/**
 * AgentBridge: packages failing code + telemetry + performance target into a
 * prompt, asks an LLM for a surgical fix plus a regression/perf test, and
 * validates the shape of what comes back before anything touches disk.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { CodeLocation, NormalizedAlert, PatchProposal, SourceFile } from "../types.js";

export const PatchProposalSchema = z.object({
  rootCause: z.string().describe("One or two sentences: the precise root cause, referencing the telemetry."),
  summary: z.string().describe("Short PR-style summary of the change."),
  patchedSource: z.string().describe("The COMPLETE new contents of the target file, not a diff."),
  test: z.object({
    path: z.string().describe("Test file path relative to the project root, e.g. tests/orders.tdai.test.ts"),
    content: z.string().describe("Complete test file contents."),
  }),
  expectedImpact: z.string().describe("Expected effect on the reported metric, e.g. '201 queries -> 2; ~3s -> ~30ms'."),
});

export interface PatchPrompt {
  system: string;
  user: string;
}

export interface PatchRequest {
  alert: NormalizedAlert;
  location: CodeLocation;
  /** Path of the target file relative to its project root (the dir with package.json). */
  projectRelativePath: string;
  source: string;
  relatedFiles: SourceFile[];
  /** How the test will be executed, so the model writes a compatible test. */
  testRunnerHint: string;
  /** TDAI re-runs the project's benchmark on the patch and gates on the alert's target. */
  benchmarked?: boolean;
  previousAttempt?: { proposal: PatchProposal; failureLog: string };
}

/** Anything that can turn a prompt into a structured patch proposal. */
export interface PatchModelClient {
  readonly name: string;
  generate(prompt: PatchPrompt, request: PatchRequest): Promise<PatchProposal>;
}

export class AgentBridgeError extends Error {
  /** false when retrying cannot help (bad credentials, permissions). */
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "AgentBridgeError";
    this.retryable = options.retryable ?? true;
  }
}

const SYSTEM_PROMPT = `You are TDAI's remediation engineer. A production telemetry alert fired; you receive the alert, the source file it points to, and the local modules that file imports.

Your job: produce the smallest correct change to the target file that removes the root cause and meets the performance target, plus one test file that proves it.

Rules for the patch:
- Return the complete new file in patchedSource. Keep the public API (exported names, signatures, return shapes and ordering) unchanged unless the alert proves it is wrong.
- Fix the cause, not the symptom: no caching hacks, no swallowed errors, no raised timeouts or thresholds.
- Only use APIs that exist in the provided related files or the language's standard library. Do not add dependencies.
- If you notice a closely related latent bug on the same code path (e.g. a crash on missing data), fix it too and say so in summary.

Rules for the test:
- It must fail against the original code and pass against your patch.
- Assert the metric from the alert directly when possible (e.g. number of queries issued, or elapsed time under the target), plus functional equivalence of the output.
- Import the code under test with a path relative to the test file's own location.
- Keep it deterministic and fast (under a few seconds).`;

function describeAlert(a: NormalizedAlert): string {
  const lines = [
    `Source: ${a.source} | Kind: ${a.kind} | Severity: ${a.severity}${a.service ? ` | Service: ${a.service}` : ""}`,
    `Title: ${a.title}`,
    `Message: ${a.message}`,
  ];
  if (a.query) lines.push(`Query: ${a.query}`);
  if (a.queryCount !== undefined) lines.push(`Executions of this query per request: ${a.queryCount}`);
  if (a.observedMs !== undefined) lines.push(`Observed latency: ${Math.round(a.observedMs)} ms`);
  if (a.targetMs !== undefined) lines.push(`Performance target: <= ${Math.round(a.targetMs)} ms`);
  if (a.stackTrace) lines.push(`Stack trace:\n${a.stackTrace}`);
  return lines.join("\n");
}

function numbered(source: string, highlight?: number): string {
  return source
    .split("\n")
    .map((l, i) => `${i + 1 === highlight ? ">>" : "  "}${String(i + 1).padStart(4)} | ${l}`)
    .join("\n");
}

export function buildPatchPrompt(req: PatchRequest): PatchPrompt {
  const related = req.relatedFiles
    .map((f) => `<related_file path="${f.relativePath}">\n${f.content}\n</related_file>`)
    .join("\n\n");

  let user = `<telemetry_alert>\n${describeAlert(req.alert)}\n</telemetry_alert>

<target_file path="${req.projectRelativePath}" workspace_path="${req.location.relativePath}"${
    req.location.line ? ` reported_line="${req.location.line}"` : ""
  }>
${numbered(req.source, req.location.line)}
</target_file>

${related ? `${related}\n\n` : ""}<test_runner>${req.testRunnerHint}</test_runner>

Paths: test.path is relative to the project root, the same root as the target_file path "${req.projectRelativePath}" (not the workspace_path). Tests run with the project root as working directory.${
    req.benchmarked
      ? "\n\nAcceptance: after your test passes, TDAI runs the project's own benchmark against the patched code. The patch is rejected unless it runs without errors and meets the performance target above."
      : ""
  }

Write the fix and the test.`;

  if (req.previousAttempt) {
    user += `

<previous_attempt_failed>
Your previous patch was rejected by the validation run. Summary you gave: ${req.previousAttempt.proposal.summary}
Test output (truncated):
${req.previousAttempt.failureLog.slice(-6000)}
</previous_attempt_failed>
Address the failure above and return a corrected patch and test.`;
  }
  return { system: SYSTEM_PROMPT, user };
}

const TEST_PATH_RE = /^(?!\/)(?!.*\.\.)[\w./-]+\.(test|spec)\.(m|c)?(t|j)sx?$/;

/** Rejects proposals that are unusable or unsafe before they reach the sandbox. */
export function checkProposal(proposal: PatchProposal, original: string, projectPrefix = ""): PatchProposal {
  const p = PatchProposalSchema.parse(proposal);
  if (p.patchedSource.trim() === "") throw new AgentBridgeError("Model returned an empty patchedSource");
  if (p.patchedSource.trim() === original.trim()) throw new AgentBridgeError("Model returned the file unchanged");
  if (/^(diff --git|--- a\/|@@ )/m.test(p.patchedSource.slice(0, 200))) {
    throw new AgentBridgeError("Model returned a diff instead of the full file");
  }
  let testPath = p.test.path.replace(/\\/g, "/").replace(/^\.\//, "");
  // Models sometimes answer with the workspace path (e.g. mock-app/tests/x.test.ts) although the
  // contract is project-relative; left as is, the test lands one level too deep in the sandbox.
  const prefix = projectPrefix.replace(/\/+$/, "");
  if (prefix && testPath.startsWith(`${prefix}/`)) testPath = testPath.slice(prefix.length + 1);
  if (!TEST_PATH_RE.test(testPath)) {
    throw new AgentBridgeError(`Unsafe or non-test path for generated test: ${p.test.path}`);
  }
  if (p.test.content.trim() === "") throw new AgentBridgeError("Model returned an empty test");
  return { ...p, test: { ...p.test, path: testPath } };
}

/** Workspace path of the project root, e.g. "mock-app" for mock-app/src/orders.ts vs src/orders.ts. */
function projectPrefixOf(req: PatchRequest): string {
  const ws = req.location.relativePath;
  const rel = req.projectRelativePath;
  return ws.endsWith(rel) ? ws.slice(0, ws.length - rel.length).replace(/\/+$/, "") : "";
}

export class AgentBridge {
  constructor(private readonly client: PatchModelClient) {}

  get clientName(): string {
    return this.client.name;
  }

  async proposePatch(req: PatchRequest): Promise<PatchProposal> {
    const prompt = buildPatchPrompt(req);
    const proposal = await this.client.generate(prompt, req);
    return checkProposal(proposal, req.source, projectPrefixOf(req));
  }
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export interface AnthropicPatchClientOptions {
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  client?: Anthropic;
}

/** Live client: Claude via the official SDK, with schema-validated structured output. */
export class AnthropicPatchClient implements PatchModelClient {
  readonly name: string;
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: NonNullable<AnthropicPatchClientOptions["effort"]>;
  private readonly maxTokens: number;

  constructor(opts: AnthropicPatchClientOptions = {}) {
    this.client = opts.client ?? new Anthropic();
    this.model = opts.model ?? "claude-opus-5-5";
    this.effort = opts.effort ?? "high";
    this.maxTokens = opts.maxTokens ?? 32_000;
    this.name = `anthropic:${this.model}`;
  }

  async generate(prompt: PatchPrompt): Promise<PatchProposal> {
    try {
      const stream = this.client.beta.messages.stream({
        model: this.model,
        max_tokens: this.maxTokens,
        // Re-route automatically if a safety classifier declines (e.g. on exploit-looking stack traces).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: this.effort, format: betaZodOutputFormat(PatchProposalSchema) },
        system: prompt.system,
        messages: [{ role: "user", content: prompt.user }],
      });
      const message = await stream.finalMessage();

      if (message.stop_reason === "refusal") {
        throw new AgentBridgeError(`Model declined the request (${message.stop_details?.category ?? "unspecified"})`);
      }
      if (message.stop_reason === "max_tokens") {
        throw new AgentBridgeError("Model output was truncated (max_tokens); raise maxTokens");
      }
      const parsed = message.parsed_output;
      if (!parsed) throw new AgentBridgeError("Model response did not match the patch schema");
      return parsed;
    } catch (err) {
      if (err instanceof AgentBridgeError) throw err;
      if (err instanceof Anthropic.AuthenticationError) {
        throw new AgentBridgeError("Anthropic authentication failed: set ANTHROPIC_API_KEY or run `ant auth login`", {
          retryable: false,
        });
      }
      if (err instanceof Anthropic.PermissionDeniedError) {
        throw new AgentBridgeError(`Anthropic permission denied: ${err.message}`, { retryable: false });
      }
      if (err instanceof Anthropic.RateLimitError) throw new AgentBridgeError("Anthropic rate limit hit; retry later");
      if (err instanceof Anthropic.APIError) throw new AgentBridgeError(`Anthropic API error ${err.status}: ${err.message}`);
      throw err;
    }
  }
}

/**
 * Offline client: replays a previously recorded proposal for a given file.
 * Used for demos and CI without network access or API keys. Recordings live at
 * <replayDir>/<workspace-relative path with "/" replaced by "__">.json
 */
export class ReplayPatchClient implements PatchModelClient {
  readonly name = "replay";
  constructor(private readonly replayDir: string) {}

  static recordingName(relativePath: string): string {
    return `${relativePath.replace(/[\\/]/g, "__")}.json`;
  }

  async generate(_prompt: PatchPrompt, request: PatchRequest): Promise<PatchProposal> {
    const file = path.join(this.replayDir, ReplayPatchClient.recordingName(request.location.relativePath));
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch {
      throw new AgentBridgeError(`No replay recording for ${request.location.relativePath} (expected ${file})`);
    }
    return PatchProposalSchema.parse(JSON.parse(raw));
  }
}
