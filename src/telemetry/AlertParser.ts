/**
 * AlertParser: turns vendor webhook payloads (Grafana, Prometheus Alertmanager,
 * Datadog, or TDAI's own generic format) into NormalizedAlerts, and exposes them
 * over a small dependency-free HTTP webhook server.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { AlertKind, AlertSeverity, AlertSource, NormalizedAlert } from "../types.js";
import { silentLogger, type Logger } from "../util/logger.js";

export class AlertParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertParseError";
  }
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => {
  if (typeof v === "string") return v.trim() === "" ? undefined : v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
};

/** Returns the first non-empty string among the given keys (case-sensitive, then snake/camel variants). */
function pick(obj: Json | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = str(obj[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Parses a duration into milliseconds. Accepts numbers (assumed ms) and strings
 * like "3200", "3200ms", "3.2s", "1m", "850 µs".
 */
export function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|us|µs)?\s*$/i.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]);
  switch ((m[2] ?? "ms").toLowerCase()) {
    case "s":
    case "sec":
    case "seconds":
      return n * 1000;
    case "m":
    case "min":
      return n * 60_000;
    case "us":
    case "µs":
      return n / 1000;
    default:
      return n;
  }
}

function parseIntSafe(value: unknown): number | undefined {
  const s = str(value);
  if (s === undefined) return undefined;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function normalizeSeverity(value: string | undefined): AlertSeverity {
  const v = (value ?? "").toLowerCase();
  if (["critical", "crit", "error", "page", "p1", "high", "alert"].includes(v)) return "critical";
  if (["info", "informational", "low", "p4", "p5", "success"].includes(v)) return "info";
  return "warning";
}

const KIND_ALIASES: Record<string, AlertKind> = {
  exception: "exception",
  error: "exception",
  crash: "exception",
  slow_query: "slow_query",
  "slow-query": "slow_query",
  slowquery: "slow_query",
  n_plus_one: "slow_query",
  high_latency: "high_latency",
  "high-latency": "high_latency",
  latency: "high_latency",
  performance: "high_latency",
};

function inferKind(explicit: string | undefined, fields: Partial<NormalizedAlert>): AlertKind {
  const alias = explicit ? KIND_ALIASES[explicit.toLowerCase()] : undefined;
  if (alias) return alias;
  if (fields.query) return "slow_query";
  if (fields.observedMs !== undefined || fields.targetMs !== undefined) return "high_latency";
  return "exception";
}

/** Extracts "key:value" pairs from Datadog-style tags (string or array). */
function parseTags(tags: unknown): Record<string, string> {
  const list = Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(",") : [];
  const out: Record<string, string> = {};
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const [k, ...rest] = raw.trim().split(":");
    if (k) out[k] = rest.join(":") || "true";
  }
  return out;
}

function toStringRecord(v: unknown): Record<string, string> {
  if (!isObject(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    const s = str(val);
    if (s !== undefined) out[k] = s;
  }
  return out;
}

interface Fields {
  source: AlertSource;
  title?: string;
  message?: string;
  severity?: string;
  kind?: string;
  service?: string;
  stackTrace?: string;
  filePath?: string;
  line?: unknown;
  query?: string;
  queryCount?: unknown;
  observed?: unknown;
  target?: unknown;
  labels: Record<string, string>;
  id?: string;
  fingerprint?: string;
}

/** Common field extraction from a flat bag of annotations/labels/custom fields. */
function fieldsFrom(bag: Json): Omit<Fields, "source" | "labels"> {
  return {
    title: pick(bag, "title", "summary", "alertname", "name"),
    message: pick(bag, "message", "description", "body", "text"),
    severity: pick(bag, "severity", "priority", "alert_type", "level"),
    kind: pick(bag, "kind", "tdai_kind", "type"),
    service: pick(bag, "service", "service_name", "app", "job"),
    stackTrace: pick(bag, "stack_trace", "stackTrace", "stacktrace", "stack", "error_stack"),
    filePath: pick(bag, "file", "file_path", "filePath", "code_filepath", "code.filepath"),
    line: bag.line ?? bag.lineno ?? bag["code.lineno"] ?? bag.code_lineno,
    query: pick(bag, "query", "sql", "db_statement", "db.statement"),
    queryCount: bag.query_count ?? bag.queryCount ?? bag.executions,
    observed: bag.observed_ms ?? bag.observedMs ?? bag.duration_ms ?? bag.durationMs ?? bag.duration ?? bag.p95,
    target: bag.target_ms ?? bag.targetMs ?? bag.threshold_ms ?? bag.thresholdMs ?? bag.slo_ms ?? bag.threshold,
  };
}

function build(f: Fields, receivedAt: string): NormalizedAlert {
  const observedMs = parseDurationMs(f.observed);
  const targetMs = parseDurationMs(f.target);
  const partial: Partial<NormalizedAlert> = { query: f.query, observedMs, targetMs };
  const kind = inferKind(f.kind, partial);
  const title = f.title ?? f.message?.split("\n")[0] ?? `${kind} alert`;

  if (!f.stackTrace && !f.filePath && !f.query && !f.message && !f.title) {
    throw new AlertParseError("Alert carries no actionable content (no stack trace, file, query or message)");
  }

  const fingerprint =
    f.fingerprint ??
    createHash("sha256")
      .update([kind, f.service ?? "", f.filePath ?? "", f.query ?? "", title].join("|"))
      .digest("hex")
      .slice(0, 16);

  return {
    id: f.id ?? randomUUID(),
    fingerprint,
    source: f.source,
    kind,
    severity: normalizeSeverity(f.severity),
    title,
    message: f.message ?? title,
    service: f.service,
    stackTrace: f.stackTrace,
    filePath: f.filePath,
    line: parseIntSafe(f.line),
    query: f.query,
    queryCount: parseIntSafe(f.queryCount),
    observedMs,
    targetMs,
    labels: f.labels,
    receivedAt,
  };
}

/** Grafana unified alerting & Prometheus Alertmanager share the `alerts[]` shape. */
function parseAlertmanagerLike(payload: Json, receivedAt: string): NormalizedAlert[] {
  const alerts = payload.alerts as unknown[];
  const source: AlertSource =
    "orgId" in payload || alerts.some((a) => isObject(a) && ("dashboardURL" in a || "panelURL" in a))
      ? "grafana"
      : "prometheus";
  const commonLabels = toStringRecord(payload.commonLabels);
  const commonAnnotations = toStringRecord(payload.commonAnnotations);

  const out: NormalizedAlert[] = [];
  for (const raw of alerts) {
    if (!isObject(raw)) continue;
    if (str(raw.status) === "resolved") continue; // nothing to fix
    const labels = { ...commonLabels, ...toStringRecord(raw.labels) };
    const annotations = { ...commonAnnotations, ...toStringRecord(raw.annotations) };
    // Grafana puts numeric values in `values` ({ A: 3120 }) — use the first as the observation.
    const values = isObject(raw.values) ? Object.values(raw.values).find((v) => typeof v === "number") : undefined;
    const bag: Json = { ...labels, ...annotations };
    const fields = fieldsFrom(bag);
    out.push(
      build(
        {
          ...fields,
          title: pick(annotations, "summary", "title") ?? pick(labels, "alertname") ?? fields.title,
          observed: fields.observed ?? values,
          source,
          labels,
          fingerprint: str(raw.fingerprint),
        },
        receivedAt,
      ),
    );
  }
  return out;
}

function parseDatadog(payload: Json, receivedAt: string): NormalizedAlert[] {
  const tags = parseTags(payload.tags);
  const fields = fieldsFrom({ ...tags, ...payload });
  return [
    build(
      {
        ...fields,
        title: pick(payload, "title", "event_title") ?? fields.title,
        message: pick(payload, "body", "event_msg", "text") ?? fields.message,
        severity: pick(payload, "alert_type", "priority") ?? tags.severity,
        service: tags.service ?? fields.service,
        source: "datadog",
        labels: tags,
        id: str(payload.id),
      },
      receivedAt,
    ),
  ];
}

function parseGeneric(payload: Json, receivedAt: string): NormalizedAlert[] {
  return [build({ ...fieldsFrom(payload), source: "generic", labels: toStringRecord(payload.labels) }, receivedAt)];
}

/**
 * Parses any supported payload into zero or more normalized alerts.
 * Throws AlertParseError when the payload is not understood.
 */
export function parseAlertPayload(payload: unknown, now: Date = new Date()): NormalizedAlert[] {
  if (!isObject(payload)) throw new AlertParseError("Alert payload must be a JSON object");
  const receivedAt = now.toISOString();
  if (Array.isArray(payload.alerts)) return parseAlertmanagerLike(payload, receivedAt);
  if ("alert_type" in payload || "event_type" in payload || ("tags" in payload && "title" in payload)) {
    return parseDatadog(payload, receivedAt);
  }
  return parseGeneric(payload, receivedAt);
}

// ---------------------------------------------------------------------------
// HTTP webhook
// ---------------------------------------------------------------------------

export interface AlertAck {
  alertId: string;
  incidentId?: string;
  deduplicated?: boolean;
}

export interface AlertWebhookOptions {
  /** Called once per parsed alert. Must not throw for business errors; it should return quickly. */
  onAlert: (alert: NormalizedAlert) => AlertAck | Promise<AlertAck>;
  /** Optional lookup served at GET /incidents/:id. */
  getIncident?: (id: string) => unknown | undefined;
  /** If set, requests must send `Authorization: Bearer <token>` or `X-TDAI-Token: <token>`. */
  authToken?: string;
  maxBodyBytes?: number;
  logger?: Logger;
}

export interface AlertWebhookServer {
  server: http.Server;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `Payload exceeds ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

function tokenMatches(expected: string, req: http.IncomingMessage): boolean {
  const header = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? req.headers["x-tdai-token"];
  const given = Array.isArray(header) ? header[0] : header;
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Creates the webhook server.
 *   POST /webhook   (also /alerts, /webhook/grafana, /webhook/datadog, ...)
 *   GET  /healthz
 *   GET  /incidents/:id
 */
export function createAlertWebhook(options: AlertWebhookOptions): AlertWebhookServer {
  const logger = options.logger ?? silentLogger;
  const limit = options.maxBodyBytes ?? 1024 * 1024;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (req.method === "GET" && url.pathname === "/healthz") {
        return sendJson(res, 200, { status: "ok" });
      }

      if (options.authToken && !tokenMatches(options.authToken, req)) {
        throw new HttpError(401, "Missing or invalid token");
      }

      const incidentMatch = /^\/incidents\/([\w-]+)$/.exec(url.pathname);
      if (incidentMatch && options.getIncident) {
        if (req.method !== "GET") throw new HttpError(405, "Method not allowed");
        const incident = options.getIncident(incidentMatch[1]!);
        if (!incident) throw new HttpError(404, "Incident not found");
        return sendJson(res, 200, incident);
      }

      if (/^\/(webhook|alerts)(\/[\w-]+)?\/?$/.test(url.pathname)) {
        if (req.method !== "POST") throw new HttpError(405, "Method not allowed");
        const raw = await readBody(req, limit);
        let payload: unknown;
        try {
          payload = JSON.parse(raw);
        } catch {
          throw new HttpError(400, "Body is not valid JSON");
        }
        let alerts: NormalizedAlert[];
        try {
          alerts = parseAlertPayload(payload);
        } catch (err) {
          if (err instanceof AlertParseError) throw new HttpError(422, err.message);
          throw err;
        }
        const accepted: AlertAck[] = [];
        for (const alert of alerts) {
          logger.info("alert received", { id: alert.id, source: alert.source, kind: alert.kind, title: alert.title });
          accepted.push(await options.onAlert(alert));
        }
        return sendJson(res, 202, { accepted });
      }

      throw new HttpError(404, "Not found");
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      logger.error("webhook handler failed", { error: String(err) });
      return sendJson(res, 500, { error: "Internal error" });
    }
  });

  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address() as AddressInfo;
          resolve({ port: addr.port, url: `http://${host}:${addr.port}` });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
