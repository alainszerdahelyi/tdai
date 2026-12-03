/**
 * RemediationPipeline: the self-healing loop.
 *
 *   alert ─▶ locate ─▶ baseline ─▶ propose patch ─▶ validate in sandbox ─┬─▶ apply ─▶ prepare PR ─▶ (publish)
 *                                        ▲          (tests + benchmark)    │
 *                                        └──── failure log (retry) ◀───────┘
 *
 * When the alert carries a latency target, a patch is accepted only if the
 * project's benchmark, run against the patched sandbox, meets that target.
 *
 * Incidents are processed one at a time (a serial queue) so two alerts can
 * never race to rewrite the same file. Repeated firings of an alert that is
 * already being handled are deduplicated by fingerprint.
 */
import { randomUUID } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { AgentBridgeError, type AgentBridge } from "../patcher/AgentBridge.js";
import type { CodeLocator } from "../locator/CodeLocator.js";
import type { PullRequestPreparer } from "../pr/PullRequestPreparer.js";
import type { GitHubPublisher } from "../pr/GitHubPublisher.js";
import type { AlertAck } from "../telemetry/AlertParser.js";
import type { Incident, IncidentStatus, NormalizedAlert, PatchProposal } from "../types.js";
import { silentLogger, type Logger } from "../util/logger.js";
import { DEFAULT_TEST_RUNNER_HINT, type PatchValidator } from "../validator/PatchValidator.js";

export interface PipelineOptions {
  workspaceRoot: string;
  locator: CodeLocator;
  bridge: AgentBridge;
  validator: PatchValidator;
  prPreparer: PullRequestPreparer;
  maxAttempts?: number;
  /** Validate and prepare the PR, but don't write to the workspace. */
  dryRun?: boolean;
  /** Ignore alerts below this severity. */
  minSeverity?: NormalizedAlert["severity"];
  testRunnerHint?: string;
  /** Push the branch and open the PR after a successful, applied fix (--publish). */
  publisher?: Pick<GitHubPublisher, "publish">;
  logger?: Logger;
}

const SEVERITY_RANK = { info: 0, warning: 1, critical: 2 } as const;
const TERMINAL: IncidentStatus[] = ["applied", "failed", "skipped"];

function describeSample(s: { ok: boolean; durationMs: number; queryCount?: number; error?: string }): string {
  const q = s.queryCount !== undefined ? `, ${s.queryCount} queries` : "";
  return s.ok ? `${Math.round(s.durationMs)} ms${q}` : `error (${s.error ?? "unknown"})${q}`;
}

export class RemediationPipeline {
  private readonly incidents = new Map<string, Incident>();
  private readonly activeByFingerprint = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private readonly logger: Logger;
  private readonly root: string;

  constructor(private readonly opts: PipelineOptions) {
    this.logger = opts.logger ?? silentLogger;
    this.root = realpathSync(path.resolve(opts.workspaceRoot));
  }

  /** Accepts an alert and schedules it. Returns immediately (webhook-friendly). */
  submit(alert: NormalizedAlert): AlertAck {
    const existing = this.activeByFingerprint.get(alert.fingerprint);
    if (existing) {
      this.logger.info("duplicate alert folded into running incident", { incident: existing });
      return { alertId: alert.id, incidentId: existing, deduplicated: true };
    }

    const now = new Date().toISOString();
    const incident: Incident = {
      id: randomUUID(),
      alert,
      status: "received",
      createdAt: now,
      updatedAt: now,
      attempts: [],
      events: [],
    };
    this.incidents.set(incident.id, incident);
    this.activeByFingerprint.set(alert.fingerprint, incident.id);
    this.event(incident, `Received ${alert.kind} alert from ${alert.source}: ${alert.title}`);

    this.queue = this.queue
      .then(() => this.process(incident))
      .catch((err) => this.fail(incident, `Unexpected pipeline error: ${String(err)}`))
      .finally(() => this.activeByFingerprint.delete(alert.fingerprint));

    return { alertId: alert.id, incidentId: incident.id };
  }

  /** Runs an alert to completion and returns the final incident (handy for tests and CLIs). */
  async handle(alert: NormalizedAlert): Promise<Incident> {
    const { incidentId } = this.submit(alert);
    return this.waitFor(incidentId!);
  }

  async waitFor(incidentId: string): Promise<Incident> {
    await this.queue;
    const incident = this.incidents.get(incidentId);
    if (!incident) throw new Error(`Unknown incident ${incidentId}`);
    if (!TERMINAL.includes(incident.status)) return this.waitFor(incidentId);
    return incident;
  }

  getIncident(id: string): Incident | undefined {
    return this.incidents.get(id);
  }

  listIncidents(): Incident[] {
    return [...this.incidents.values()];
  }

  /** Resolves once every queued incident has finished. */
  idle(): Promise<void> {
    return this.queue;
  }

  private async process(incident: Incident): Promise<void> {
    const { alert } = incident;
    const minSeverity = this.opts.minSeverity ?? "warning";
    if (SEVERITY_RANK[alert.severity] < SEVERITY_RANK[minSeverity]) {
      return this.finish(incident, "skipped", `Severity ${alert.severity} is below ${minSeverity}`);
    }

    // 1. Locate
    this.setStatus(incident, "locating");
    const location = await this.opts.locator.locate(alert);
    if (!location) {
      return this.fail(incident, "Could not map the alert's stack trace or file path to a workspace file");
    }
    incident.location = location;
    this.event(incident, `Located ${location.relativePath}${location.line ? `:${location.line}` : ""} (${location.strategy})`);

    const { source: original, related } = await this.opts.locator.readContext(location);
    const projectRoot = await this.opts.validator.findProjectRoot(location.absolutePath);
    const projectRelativePath = path.relative(projectRoot, location.absolutePath).split(path.sep).join("/");

    // 1b. Baseline: measure the unpatched code, so a fix is judged by numbers, not by its own test.
    const validator = this.opts.validator;
    if (alert.targetMs !== undefined && !validator.hasBenchmark) {
      return this.fail(
        incident,
        `The alert sets a latency target of ${Math.round(alert.targetMs)} ms, but no benchmark is configured, so no fix could be verified (set TDAI_BENCHMARK)`,
      );
    }
    if (validator.hasBenchmark) {
      this.event(incident, "Measuring baseline performance of the unpatched code");
      try {
        incident.baseline = await validator.measureBaseline(projectRoot);
      } catch (err) {
        return this.fail(incident, `Benchmark failed on the unpatched code: ${(err as Error).message}`);
      }
      const b = incident.baseline;
      this.event(incident, `Baseline: ${describeSample(b)}`);
      if (b.ok && alert.targetMs !== undefined && b.durationMs <= alert.targetMs) {
        return this.finish(
          incident,
          "skipped",
          `Could not reproduce: the unpatched code already meets the ${Math.round(alert.targetMs)} ms target (${Math.round(b.durationMs)} ms)`,
        );
      }
    }

    // 2-3. Propose + validate, with feedback on failure
    const maxAttempts = this.opts.maxAttempts ?? 3;
    let previous: { proposal: PatchProposal; failureLog: string } | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const record: Incident["attempts"][number] = { attempt };
      incident.attempts.push(record);

      this.setStatus(incident, "patching");
      this.event(incident, `Attempt ${attempt}/${maxAttempts}: asking ${this.opts.bridge.clientName} for a patch`);
      let proposal: PatchProposal;
      try {
        proposal = await this.opts.bridge.proposePatch({
          alert,
          location,
          projectRelativePath,
          source: original,
          relatedFiles: related,
          testRunnerHint: this.opts.testRunnerHint ?? DEFAULT_TEST_RUNNER_HINT,
          benchmarked: validator.hasBenchmark,
          previousAttempt: previous,
        });
      } catch (err) {
        record.error = err instanceof Error ? err.message : String(err);
        this.event(incident, `Patch generation failed: ${record.error}`);
        if (err instanceof AgentBridgeError && !err.retryable) {
          return this.fail(incident, `Model client error (not retried): ${record.error}`);
        }
        previous = undefined;
        continue;
      }
      record.proposal = proposal;
      this.event(incident, `Proposed: ${proposal.summary}`);

      this.setStatus(incident, "validating");
      const validation = await this.opts.validator.validate({
        incidentId: incident.id,
        attempt,
        projectRoot,
        targetFile: location.absolutePath,
        proposal,
        performance: validator.hasBenchmark ? { targetMs: alert.targetMs, baseline: incident.baseline } : undefined,
      });
      record.validation = validation;
      const perf = validation.performance;
      if (perf) this.event(incident, `Performance gate ${perf.passed ? "passed" : "failed"}: ${perf.reason}${perf.after.queryCount !== undefined ? `, ${perf.after.queryCount} queries` : ""} (median of ${perf.runs})`);
      if (!validation.passed) {
        const why = validation.timedOut ? "timed out" : perf && !perf.passed ? "performance target missed" : `exit code ${validation.exitCode}`;
        this.event(incident, `Validation failed (${why}); feeding the log back to the model`);
        previous = { proposal, failureLog: validation.output };
        continue;
      }
      this.event(incident, `Validation passed in ${Math.round(validation.durationMs)} ms`);

      // 4. Apply
      const testAbs = path.resolve(projectRoot, proposal.test.path);
      const testRelativePath = path.relative(this.root, testAbs).split(path.sep).join("/");
      if (!this.opts.dryRun) {
        await this.apply(incident.id, location.absolutePath, proposal.patchedSource, testAbs, proposal.test.content);
        this.event(incident, `Wrote ${location.relativePath} and ${testRelativePath} (backup in .tdai/backups/${incident.id})`);
      } else {
        this.event(incident, "Dry run: workspace left untouched");
      }

      // 5. Prepare PR
      incident.pullRequest = await this.opts.prPreparer.prepare({
        incident,
        relativePath: location.relativePath,
        testRelativePath,
        original,
        proposal,
        validation,
      });
      this.event(incident, `Pull request prepared on branch ${incident.pullRequest.branch}`);

      // 6. Publish (opt-in)
      if (this.opts.publisher) {
        if (this.opts.dryRun) {
          this.event(incident, "Publish skipped: dry run leaves the workspace untouched, so there is nothing to commit");
        } else {
          const result = await this.opts.publisher.publish(incident.pullRequest);
          incident.pullRequest.publication = result;
          this.event(incident, result.message);
        }
      }
      return this.finish(incident, "applied", "Remediation complete");
    }

    return this.fail(incident, `No valid patch after ${maxAttempts} attempt(s)`);
  }

  private async apply(id: string, target: string, content: string, testPath: string, testContent: string): Promise<void> {
    const backupDir = path.join(this.root, ".tdai", "backups", id);
    await fs.mkdir(backupDir, { recursive: true });
    await fs.copyFile(target, path.join(backupDir, path.basename(target)));
    // Write atomically so a crash never leaves a half-written source file.
    const tmp = `${target}.tdai-tmp`;
    await fs.writeFile(tmp, content, "utf8");
    await fs.rename(tmp, target);
    await fs.mkdir(path.dirname(testPath), { recursive: true });
    await fs.writeFile(testPath, testContent, "utf8");
  }

  private setStatus(incident: Incident, status: IncidentStatus): void {
    incident.status = status;
    incident.updatedAt = new Date().toISOString();
  }

  private event(incident: Incident, message: string): void {
    incident.events.push({ at: new Date().toISOString(), message });
    this.logger.info(message, { incident: incident.id.slice(0, 8) });
  }

  private finish(incident: Incident, status: IncidentStatus, message: string): void {
    this.setStatus(incident, status);
    this.event(incident, message);
  }

  private fail(incident: Incident, error: string): void {
    incident.error = error;
    this.setStatus(incident, "failed");
    this.event(incident, `FAILED: ${error}`);
  }
}
