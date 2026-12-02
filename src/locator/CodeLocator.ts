/**
 * CodeLocator: maps what telemetry reports (stack frames, container paths such
 * as /app/src/orders.js:42, file:// URLs) to a real file in the local workspace.
 *
 * Resolution order per candidate path:
 *   1. exact            – absolute path that already lives inside the workspace
 *   2. mapped           – configured prefix mapping, e.g. /app -> mock-app
 *   3. workspace-relative
 *   4. suffix           – longest path-suffix match against the workspace index
 *
 * Every result is guaranteed to be inside the workspace root (no traversal).
 */
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeLocation, NormalizedAlert, SourceFile, StackFrame } from "../types.js";

export interface PathMapping {
  /** Prefix as seen by telemetry, e.g. "/app" or "/usr/src/service". */
  from: string;
  /** Workspace-relative (or absolute) directory it corresponds to. */
  to: string;
}

export interface CodeLocatorOptions {
  workspaceRoot: string;
  pathMappings?: PathMapping[];
  ignoreDirs?: string[];
  /** Max files to index for suffix matching. */
  maxIndexedFiles?: number;
}

const DEFAULT_IGNORES = ["node_modules", ".git", ".tdai", "dist", "build", "coverage", ".next", "__pycache__", ".venv"];
const SOURCE_EXT = /\.(m|c)?(t|j)sx?$|\.py$|\.go$|\.rb$|\.java$|\.kt$|\.php$|\.cs$|\.rs$/;
/** When a compiled .js path is reported, the source of truth may be .ts. */
const SIBLING_EXTS: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".mts"],
  ".mjs": [".mts", ".ts"],
  ".cjs": [".cts", ".ts"],
  ".jsx": [".tsx"],
};

/**
 * Parses V8 (Node/Chrome), Python and generic "path:line[:col]" stack traces.
 * Frames are returned innermost-first, as they appear in V8 traces
 * (Python traces are reversed so the innermost frame comes first too).
 */
export function parseStackTrace(trace: string): StackFrame[] {
  const frames: StackFrame[] = [];
  const lines = trace.split(/\r?\n/);
  const python: StackFrame[] = [];

  for (const line of lines) {
    // V8: "    at fn (/app/src/x.ts:12:5)" or "    at /app/src/x.ts:12:5" or "at async fn (file:///...)"
    const v8 = /^\s*at\s+(?:(.+?)\s+\()?((?:file:\/\/)?[^()\s][^()]*?):(\d+)(?::(\d+))?\)?\s*$/.exec(line);
    if (v8) {
      frames.push({ fn: v8[1]?.replace(/^async\s+/, ""), file: v8[2]!, line: Number(v8[3]), column: v8[4] ? Number(v8[4]) : undefined });
      continue;
    }
    // Python: '  File "/app/orders.py", line 42, in get_orders'
    const py = /^\s*File "([^"]+)", line (\d+)(?:, in (.+))?/.exec(line);
    if (py) {
      python.push({ file: py[1]!, line: Number(py[2]), fn: py[3]?.trim() });
      continue;
    }
    // Generic: "/app/main.go:42" or "src/foo.rb:10:in `bar'"
    const generic = /((?:[\w.@-]+)?\/[\w./@-]+\.[a-z]{1,5}):(\d+)(?::(\d+))?/i.exec(line);
    if (generic) frames.push({ file: generic[1]!, line: Number(generic[2]), column: generic[3] ? Number(generic[3]) : undefined });
  }
  return [...python.reverse(), ...frames];
}

/** Frames from runtimes or dependencies are never the thing to patch. */
export function isApplicationFrame(frame: StackFrame): boolean {
  const f = frame.file;
  return !(
    f.startsWith("node:") ||
    f.startsWith("internal/") ||
    f.includes("/node_modules/") ||
    f.includes("site-packages/") ||
    f.includes("/usr/lib/python") ||
    f === "<anonymous>" ||
    f.startsWith("native")
  );
}

const toPosix = (p: string) => p.split(path.sep).join("/");

export class CodeLocator {
  private readonly root: string;
  private readonly mappings: PathMapping[];
  private readonly ignores: Set<string>;
  private readonly maxIndexedFiles: number;
  private index: string[] | undefined;

  constructor(options: CodeLocatorOptions) {
    // Resolve symlinks (e.g. macOS /tmp -> /private/tmp) so containment checks are reliable.
    this.root = realpathSync(path.resolve(options.workspaceRoot));
    // Longest prefix first so "/app/src" wins over "/app".
    this.mappings = [...(options.pathMappings ?? [])].sort((a, b) => b.from.length - a.from.length);
    this.ignores = new Set(options.ignoreDirs ?? DEFAULT_IGNORES);
    this.maxIndexedFiles = options.maxIndexedFiles ?? 50_000;
  }

  get workspaceRoot(): string {
    return this.root;
  }

  /** Locates the file to patch for an alert, or returns undefined. */
  async locate(alert: NormalizedAlert): Promise<CodeLocation | undefined> {
    const candidates: StackFrame[] = [];
    if (alert.filePath) candidates.push({ file: alert.filePath, line: alert.line });
    if (alert.stackTrace) candidates.push(...parseStackTrace(alert.stackTrace).filter(isApplicationFrame));

    for (const frame of candidates) {
      const resolved = await this.resolvePath(frame.file);
      if (resolved) return { ...resolved, line: frame.line, frame };
    }
    return undefined;
  }

  /** Resolves a single reported path to a workspace file. */
  async resolvePath(reported: string): Promise<Omit<CodeLocation, "line" | "frame"> | undefined> {
    let p = reported.trim();
    if (p.startsWith("file://")) {
      try {
        p = fileURLToPath(p);
      } catch {
        return undefined;
      }
    }
    p = p.replace(/\\/g, "/").replace(/[?#].*$/, "");

    if (path.isAbsolute(p)) {
      const hit = await this.existingInside(p);
      if (hit) return this.result(hit, "exact");
    }

    for (const m of this.mappings) {
      const from = m.from.replace(/\/+$/, "");
      if (p === from || p.startsWith(`${from}/`)) {
        const target = path.resolve(this.root, m.to, `.${p.slice(from.length)}`);
        const hit = await this.existingInside(target);
        if (hit) return this.result(hit, "mapped");
      }
    }

    if (!path.isAbsolute(p)) {
      const hit = await this.existingInside(path.resolve(this.root, p));
      if (hit) return this.result(hit, "workspace-relative");
    }

    const suffixHit = await this.suffixMatch(p);
    return suffixHit ? this.result(suffixHit, "suffix") : undefined;
  }

  /** Reads the located file plus its relative imports (one level), for LLM context. */
  async readContext(location: CodeLocation, maxBytesPerFile = 40_000): Promise<{ source: string; related: SourceFile[] }> {
    const source = await fs.readFile(location.absolutePath, "utf8");
    const related: SourceFile[] = [];
    const importRe = /(?:import|export)[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
    const seen = new Set<string>();
    for (const m of source.matchAll(importRe)) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const base = path.resolve(path.dirname(location.absolutePath), spec);
      const hit = await this.existingInside(base);
      if (!hit || seen.has(hit) || hit === location.absolutePath) continue;
      seen.add(hit);
      const content = await fs.readFile(hit, "utf8");
      related.push({ relativePath: toPosix(path.relative(this.root, hit)), content: content.slice(0, maxBytesPerFile) });
      if (related.length >= 8) break;
    }
    return { source, related };
  }

  private result(abs: string, strategy: CodeLocation["strategy"]): Omit<CodeLocation, "line" | "frame"> {
    return { absolutePath: abs, relativePath: toPosix(path.relative(this.root, abs)), strategy };
  }

  private isInside(abs: string): boolean {
    const rel = path.relative(this.root, abs);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  /** Returns the real path if it is a file inside the workspace (trying .js -> .ts siblings). */
  private async existingInside(abs: string): Promise<string | undefined> {
    const ext = path.extname(abs);
    const variants = [abs, ...(SIBLING_EXTS[ext] ?? []).map((e) => abs.slice(0, -ext.length) + e)];
    if (ext === "") variants.push(...[".ts", ".js", ".tsx", "/index.ts", "/index.js"].map((e) => abs + e));
    for (const candidate of variants) {
      try {
        const real = await fs.realpath(candidate);
        if (!this.isInside(real)) continue;
        if ((await fs.stat(real)).isFile()) return real;
      } catch {
        /* not found, try next */
      }
    }
    return undefined;
  }

  private async suffixMatch(reported: string): Promise<string | undefined> {
    const segments = reported.split("/").filter((s) => s && s !== "." && s !== "..");
    if (segments.length === 0) return undefined;
    const files = await this.getIndex();

    const stripExt = (s: string) => s.replace(/\.(m|c)?(t|j)sx?$/, "");
    const wanted = segments.map((s, i) => (i === segments.length - 1 ? stripExt(s) : s));

    let best: { file: string; score: number } | undefined;
    let tie = false;
    for (const file of files) {
      const parts = file.split("/");
      parts[parts.length - 1] = stripExt(parts[parts.length - 1]!);
      let score = 0;
      while (
        score < wanted.length &&
        score < parts.length &&
        wanted[wanted.length - 1 - score] === parts[parts.length - 1 - score]
      ) {
        score++;
      }
      if (score === 0) continue;
      if (!best || score > best.score) {
        best = { file, score };
        tie = false;
      } else if (score === best.score) {
        tie = true;
      }
    }
    // A bare filename match that is ambiguous is not trustworthy.
    if (!best || (tie && best.score < 2)) return undefined;
    return path.join(this.root, best.file);
  }

  private async getIndex(): Promise<string[]> {
    if (this.index) return this.index;
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (out.length >= this.maxIndexedFiles) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!this.ignores.has(e.name) && !e.name.startsWith(".")) await walk(path.join(dir, e.name));
        } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
          out.push(toPosix(path.relative(this.root, path.join(dir, e.name))));
        }
      }
    };
    await walk(this.root);
    this.index = out.sort();
    return this.index;
  }

  /** Forget the cached file index (call after files are added). */
  invalidate(): void {
    this.index = undefined;
  }
}

/** Parses "/app=mock-app,/srv=services/api" into PathMappings. */
export function parsePathMappings(spec: string | undefined): PathMapping[] {
  if (!spec) return [];
  return spec
    .split(",")
    .map((pair) => pair.split("="))
    .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1])
    .map(([from, to]) => ({ from: from.trim(), to: to.trim() }));
}
