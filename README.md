# TelemetryDrivenAI (TDAI)

TDAI turns production telemetry into reviewed code fixes. When an alert fires, it:

1. parses the alert (Grafana, Prometheus Alertmanager, Datadog or a generic JSON shape),
2. maps the stack trace or container path to a file in your workspace,
3. asks Claude for a small fix **plus a test that proves it**,
4. runs that test and your existing tests in an isolated sandbox, and sends any failure log back to the model for another attempt,
5. applies the fix and prepares a pull request (branch, title, body, diff) for a human to review.

```
 Grafana / Prometheus / Datadog
            │  POST /webhook
            ▼
 ┌─────────────────────┐   NormalizedAlert   ┌──────────────────┐   CodeLocation + context
 │ telemetry/          │ ──────────────────▶ │ locator/         │ ─────────────────────────┐
 │ AlertParser         │                     │ CodeLocator      │                          │
 └─────────────────────┘                     └──────────────────┘                          ▼
                                                                                ┌──────────────────┐
 ┌─────────────────────┐   PreparedPR        ┌──────────────────┐  proposal     │ patcher/         │
 │ pr/                 │ ◀────────────────── │ pipeline/        │ ◀──────────── │ AgentBridge      │──▶ Claude
 │ PullRequestPreparer │                     │ Remediation-     │               └──────────────────┘
 └─────────────────────┘                     │ Pipeline         │  failure log ▲        │
                                             └──────────────────┘ ─────────────┘        ▼
                                                      │                         ┌──────────────────┐
                                                      └──── validate ─────────▶ │ validator/       │
                                                                                │ PatchValidator   │ (sandbox)
                                                                                └──────────────────┘
```

## Quick start

```bash
npm install
npm run simulate          # full self-healing demo against ./mock-app
npm test                  # 53 tests, including end-to-end runs in a real sandbox
```

`npm run simulate` actually runs the mock app. It measures the slow endpoint, builds a Grafana alert from the real latency, query count and call-site stack trace, and sends that alert to TDAI. It then follows the incident and profiles the app again afterwards:

```
1. Profiling mock-app (GET /api/orders/summary)…
   latency 3255 ms, 201 queries, ok
2. Firing grafana alert
3. TDAI remediation loop
   Located mock-app/src/orders.ts:23 (mapped)
   Attempt 1/3: asking replay for a patch
   Validation passed in 158 ms
   Wrote mock-app/src/orders.ts and mock-app/tests/orders.tdai.test.ts
   Pull request prepared on branch tdai/slow-query-orders-ts-c5551ae7
4. Re-profiling patched mock-app…
   latency  3255 ms → 33 ms  (99× faster)
   queries  201 → 2
5. Pull request prepared  →  .tdai/pull-requests/<incident>/PR.md, patch.diff, pr.json
```

To run it again, restore the bug with `npm run simulate -- --reset` (or `npm run demo:reset`).

### Live Claude vs. replay

| Mode | When | What happens |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_PROFILE` is set, or `TDAI_LLM=anthropic` | `AnthropicPatchClient` calls **Claude Opus 5.5** (`claude-opus-5-5`) with adaptive thinking, effort `high` and schema-validated structured output (Zod). Server-side refusal fallback is on. |
| `replay` | no credentials, or `TDAI_LLM=replay` | `ReplayPatchClient` loads a recorded proposal from `examples/replays/`. It still goes through the same checks, the same sandbox test run and the same apply step. |

The replay mode makes the demo and CI deterministic and free to run. The model's answer is canned, but everything around it is real: locating the file, the sandbox, the tests, applying the fix and preparing the PR.

```bash
export ANTHROPIC_API_KEY=sk-ant-...
npm run simulate -- --reset            # live run against Claude
npm run simulate -- --format datadog   # or: grafana (default), prometheus
```

### Running the webhook server

```bash
npm start                                   # listens on 127.0.0.1:7070
curl -X POST localhost:7070/webhook \
  -H 'content-type: application/json' \
  --data @examples/alerts/grafana-n-plus-one.json
# -> 202 {"accepted":[{"alertId":"…","incidentId":"…"}]}
curl localhost:7070/incidents/<incidentId>  # status, events, attempts, PR
```

You can also send to the server from the simulator: `npm run simulate -- --url http://127.0.0.1:7070`.

| Endpoint | Purpose |
|---|---|
| `POST /webhook`, `/webhook/<vendor>`, `/alerts` | Ingest alerts. The webhook returns `202` right away and the fix runs asynchronously. |
| `GET /incidents/:id` | Incident state machine: `received → locating → patching → validating → applied \| failed \| skipped` |
| `GET /healthz` | Liveness check. Needs no token. |

## Components

### `src/telemetry/AlertParser.ts`
- `parseAlertPayload(payload)` returns `NormalizedAlert[]`. It recognizes:
  - **Grafana**: `alerts[]` plus `orgId`, `dashboardURL` or `panelURL`. It falls back to `values` for the observed metric.
  - **Prometheus Alertmanager**: `alerts[]` merged with `commonLabels` and `commonAnnotations`. Resolved alerts are dropped.
  - **Datadog**: `alert_type`, `event_type` or `title` plus `tags`. Tags in `key:value` form become labels.
  - **Generic**: flat JSON.
- It reads the field names the vendors use plus the OpenTelemetry ones, e.g. `stack_trace`, `code.filepath`, `code.lineno`, `db.statement`, `query_count`, `observed_ms`, `p95` and `threshold`. Durations like `"3.2s"` and `"850ms"` are normalized to ms.
- It infers the kind (`exception`, `slow_query`, `high_latency`) and builds a stable **fingerprint** so repeated firings are deduplicated.
- `createAlertWebhook()` is built on `node:http` with no framework. It has a body size limit (413), JSON validation (400), semantic validation (422), an optional shared-secret check (`TDAI_TOKEN`, compared in constant time) and a `/incidents` lookup.

### `src/locator/CodeLocator.ts`
- `parseStackTrace()` handles V8/Node (including `file://` and `async` frames), Python tracebacks and generic `path:line` frames. It skips `node:internal`, `node_modules` and `site-packages` frames.
- Paths are resolved in this order: the alert's explicit `code.filepath` → exact absolute path → **prefix mapping** (`/app` → `mock-app`) → workspace-relative → **longest-suffix match** against an index of the workspace. Compiled `.js` paths map back to their `.ts` sources.
- It refuses ambiguous bare filenames and anything that resolves **outside the workspace**, including through symlinks or `../`.
- `readContext()` also loads the file's relative imports, so the model sees the real APIs it can use. In the demo that means `db.ts` and its `IN (...)` support.

### `src/patcher/AgentBridge.ts`
- `buildPatchPrompt()` sends the alert (query, execution count, observed latency vs. target, stack trace), the target file with line numbers and the hot line marked `>>`, the related files, and how the test will be run. On a retry it also includes the previous failure log.
- The system prompt asks for the **smallest root-cause fix** with the public API unchanged, no new dependencies and no workarounds that just raise a timeout. It also asks for a test that **fails before the fix and passes after**, and that checks the metric from the alert directly.
- `checkProposal()` rejects unchanged files, diffs returned instead of whole files, and empty output. It also rejects test paths that are absolute, contain `..` or aren't `*.test.*` / `*.spec.*` files.
- `PatchModelClient` is the interface the clients implement: `AnthropicPatchClient` (live), `ReplayPatchClient` (offline), or your own, e.g. a scripted client in the tests.

### `src/validator/PatchValidator.ts`
- It copies the target's project (the nearest `package.json`) into a **temporary sandbox outside the workspace** and symlinks its `node_modules` there. It writes the patch and the generated test into the sandbox, then runs **the existing tests plus the new one** (`node --import tsx --test`, with a configurable `testCommand`).
- Your workspace is never modified during validation. Runs are killed after the timeout.
- A run counts as a pass only if it exits 0 **and** ran at least one test. A run that executed nothing is rejected.

### `src/pipeline/RemediationPipeline.ts`
- Incidents are handled through a serial queue, so two alerts can never rewrite the same file at once. Duplicate firings are folded into the incident already running. Alerts below the severity threshold are skipped.
- It makes up to `maxAttempts` attempts (default 3). Each failed validation sends its test output back to the model.
- When applying a fix, it first backs up the original to `.tdai/backups/<incident>/`, then writes the file atomically (write to a temp file, then rename) and adds the generated test. `dryRun` validates and prepares the PR without writing anything.

### `src/pr/PullRequestPreparer.ts`
For each fix it writes `.tdai/pull-requests/<incident>/` containing:
- `PR.md`: root cause, the change, expected impact, a telemetry table and the sandbox test output
- `patch.diff`: a unified diff, including the new test
- `pr.json`: branch, title, files and the exact `git` / `gh pr create` commands

It **does not push**. Merging to production should still go through a human or a CI job with scoped credentials.

## The mock app

`mock-app/src/orders.ts` has a typical N+1 problem: one customer query per order inside a loop. With a simulated round-trip of 15 ms per query, 200 orders take about 3.2 s. The same loop also hides a crash (`customer!.name`) when an order points to a deleted customer. The recorded fix batches the lookup into one `WHERE id IN (...)` query and handles missing customers. Its generated test checks the query count (≤ 2), the 200 ms latency target, unchanged output, missing customers and an empty table. That test fails 3 of 5 cases on the buggy code and passes on the fixed code.

`scripts/profile-mock-app.ts` acts like a small APM agent. It records the latency, the number of queries and the stack trace of the call site for the most frequently repeated query. It rewrites paths to `/app/src/orders.js`, as they would appear in a production container, so TDAI has to map them back to the workspace.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `TDAI_WORKSPACE` | cwd | Root of the code TDAI may read and patch |
| `TDAI_PATH_MAP` | `/app=mock-app` | Comma-separated `containerPrefix=workspaceDir` mappings |
| `TDAI_LLM` | auto | `anthropic` or `replay` |
| `TDAI_MODEL` | `claude-opus-5-5` | Model for the live client |
| `TDAI_MAX_ATTEMPTS` | `3` | Number of patch/validate rounds |
| `TDAI_DRY_RUN` | – | `1` = validate and prepare the PR, never write to the workspace |
| `TDAI_TOKEN` | – | Shared secret for the webhook (`Authorization: Bearer` or `X-TDAI-Token`) |
| `TDAI_PORT` / `TDAI_HOST` | `7070` / `127.0.0.1` | Server bind address |
| `TDAI_KEEP_SANDBOX` | – | `1` = keep sandboxes on disk for debugging |
| `TDAI_BENCHMARK` | mock-app profiler (only without `TDAI_WORKSPACE`) | Shell command that benchmarks the project. Runs in the sandboxed project dir (also in `$TDAI_PROJECT_DIR`) and prints JSON with `durationMs`, optionally `ok` and `queryCount`. Required for alerts with a latency target. |
| `TDAI_BENCHMARK_RUNS` | `3` | Benchmark runs of the patched code; the median is judged |
| `TDAI_PUBLISH` | – | `1` = push the fix branch and open a GitHub PR (same as `npm start -- --publish`) |

`npm start` and `npm run simulate` load `.env` automatically (`--env-file-if-exists`, Node ≥ 22.9). Variables already set in the shell win.

### Performance gate

A patch is accepted only if **both** hold in the sandbox:

1. the project's existing tests and the generated test pass, and
2. the project's benchmark, run against the patched code (median of `TDAI_BENCHMARK_RUNS`), finishes without errors and meets the alert's `targetMs`.

TDAI measures a baseline on an unpatched copy first. If the baseline already meets the target, the incident is skipped as not reproducible. If an alert has a target but no benchmark is configured, the incident fails before the model is asked. Benchmark numbers (before, after, target) go into the PR body and into failure feedback for the model.

Code from the model runs with credentials removed from its environment (`ANTHROPIC_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `TDAI_TOKEN`).

### Publishing (`--publish`)

`npm run simulate -- --publish` or `npm start -- --publish` commits exactly the PR's files to the PR branch on top of `HEAD`, through a temporary index, so your checked-out branch, index and working tree stay as they are. With an authenticated `gh` CLI or `GITHUB_TOKEN`/`GH_TOKEN`, TDAI pushes the branch to `origin` and opens the PR. Without credentials it pushes nothing and prints the exact `git push` and `gh pr create` commands.

## Project layout

```
src/
  telemetry/AlertParser.ts      vendor payloads → NormalizedAlert, HTTP webhook
  locator/CodeLocator.ts        stack traces / container paths → workspace files
  patcher/AgentBridge.ts        prompt, Claude + replay clients, proposal checks
  validator/PatchValidator.ts   sandboxed test runs
  pr/PullRequestPreparer.ts     branch, PR body, diff
  pipeline/RemediationPipeline.ts  orchestration, retries, apply, dedupe
  app.ts  cli/serve.ts  index.ts  types.ts
mock-app/                       the buggy service (src/, tests/)
scripts/                        simulate-alert.ts, profile-mock-app.ts, reset-mock-app.ts
examples/alerts/                sample Grafana / Prometheus / Datadog / generic payloads
examples/replays/               recorded model output for offline runs
examples/fixtures/              pristine buggy source used by reset
tests/                          node:test suites (unit + end-to-end)
```

## Limits and next steps

- **Sandbox isolation** comes from a copy in a temp directory plus a timeout. It is not a security boundary. Model-written tests run with your user's permissions. Before running this against untrusted code paths, run validation inside a container or microVM with no network.
- **Test runner**: the default is `node --test` with tsx. Other stacks need their own `testCommand` (pytest, go test, …) and `testRunnerHint`. Dependencies hoisted to a monorepo root aren't linked into the sandbox.
- **Single file per fix**: the model returns one complete file plus one test. Fixes that span several files need a multi-file proposal schema.
- **Performance proof** is only as representative as the benchmark: it measures one code path with fixed data, in the sandbox, on this machine. Wall-clock timing is not a production p95; keep targets with headroom, or gate on a deterministic metric such as query count.
- **Publishing** needs a GitHub remote named `origin` and credentials; other forges are not supported.
- **State** lives in memory. Restarting the server forgets incidents (the `.tdai/` artifacts remain).
