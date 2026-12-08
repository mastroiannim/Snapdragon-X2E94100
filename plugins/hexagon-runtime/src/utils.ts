import { access, mkdir as fsMkdir, readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ExistsFn,
  FetchFn,
  HttpResponse,
  MkdirFn,
  ReadFileFn,
} from "./types.js";

export type ScopedConfigSource = "option" | "env" | "workspace" | "global";

/** Format an HTTP hostname safely for URLs, bracketing bare IPv6 literals. */
export function formatHttpHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/** Verify that a URL uses HTTP and points strictly to a loopback host. */
export function isLoopbackUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

/** Assert that an HTTP host/port pair points strictly to loopback. */
export function assertLoopbackHost(
  host: string,
  port: number,
  contextLabel = "hexagon",
): void {
  const url = `http://${formatHttpHost(host)}:${port}/v1`;
  if (!isLoopbackUrl(url)) {
    throw new Error(
      `Endpoint non loopback rifiutato per ${contextLabel}: ${url} (consentiti solo 127.0.0.1, localhost, ::1).`,
    );
  }
}

/** Normalize a filesystem path for cross-platform equality comparisons. */
export function normalizePathForCompare(p: string | undefined): string {
  if (!p) return "";
  const normalized = resolve(p).replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Strip `//` and `/* ... *\/` comments from JSONC while preserving quoted strings. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < len) {
          out += text[++i];
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && text[i] !== "\r" && text[i] !== "\n") {
        i++;
      }
      i--;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }

    out += ch;
  }

  return out;
}

/** Strip trailing commas before `}` or `]` while preserving quoted strings. */
export function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        if (i + 1 < len) {
          out += text[++i];
        }
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < len && /\s/.test(text[j])) {
        j++;
      }
      if (j < len && (text[j] === "}" || text[j] === "]")) {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

/** Parse a JSON or JSONC string (stripping UTF-8 BOM, comments, and trailing commas). */
export function parseJsonc<T = unknown>(raw: string): T {
  const noBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(stripTrailingCommas(stripJsonComments(noBom))) as T;
}

async function defaultExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function defaultReadFile(targetPath: string): Promise<string> {
  return fsReadFile(targetPath, "utf8");
}

/**
 * Read and parse existing `kilo.json` / `kilo.jsonc` files in precedence order
 * (workspace before global). Unreadable or non-object files are skipped.
 */
export async function readKiloConfigChain(options: {
  workspaceDir?: string;
  configDir?: string;
  exists?: ExistsFn;
  readFile?: ReadFileFn;
}): Promise<Array<{ path: string; scope: "workspace" | "global"; data: Record<string, unknown> }>> {
  const exists = options.exists ?? defaultExists;
  const readFile = options.readFile ?? defaultReadFile;
  const globalBase = options.configDir ?? join(homedir(), ".config", "kilo");
  const candidates: Array<{ path: string; scope: "workspace" | "global" }> = [];
  if (options.workspaceDir) {
    candidates.push(
      { path: join(options.workspaceDir, "kilo.json"), scope: "workspace" },
      { path: join(options.workspaceDir, "kilo.jsonc"), scope: "workspace" },
    );
  }
  candidates.push(
    { path: join(globalBase, "kilo.jsonc"), scope: "global" },
    { path: join(globalBase, "kilo.json"), scope: "global" },
  );

  const results: Array<{ path: string; scope: "workspace" | "global"; data: Record<string, unknown> }> = [];
  for (const candidate of candidates) {
    try {
      if (!(await exists(candidate.path))) continue;
      const raw = await readFile(candidate.path);
      if (!raw || !raw.trim()) continue;
      const parsed = parseJsonc<unknown>(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      results.push({
        path: candidate.path,
        scope: candidate.scope,
        data: parsed as Record<string, unknown>,
      });
    } catch {
      /* ignore unreadable or malformed config files */
    }
  }
  return results;
}

/** Perform an HTTP fetch bounded by an AbortController timeout. */
export async function fetchWithTimeout(
  fetchFn: FetchFn,
  url: string,
  timeoutMs = 1_500,
  init?: Omit<RequestInit, "signal">,
): Promise<HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Normalize a `hexagon/<id>` reference into its bare model ID. */
export function normalizeModelRefId(modelRef?: string): string | undefined {
  const trimmed = modelRef?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^hexagon\//i, "");
}

/** Return true if a llama.cpp `--device` string targets an NPU HTP backend. */
export function usesHtpDevice(device?: string): boolean {
  return /\bHTP\d*\b/i.test(device ?? "");
}

/** Estimate GGUF weight size in GB (Q4_0 heuristic) from a model ID parameter tag. */
export function estimateSizeGbFromId(id: string): number {
  const m = /(?:^|[-_])(\d+(?:\.\d+)?)b(?:[-_]|$)/i.exec(id);
  if (!m) return 5.0;
  const billions = Number.parseFloat(m[1]);
  if (!Number.isFinite(billions) || billions <= 0) return 5.0;
  return Math.round(billions * 0.56 * 100) / 100;
}

/** Ensure the parent directory of `targetPath` exists. */
export async function ensureParentDir(targetPath: string, mkdir?: MkdirFn): Promise<void> {
  const parent = dirname(targetPath);
  if (!parent || parent === ".") return;
  const fn = mkdir ?? ((p: string) => fsMkdir(p, { recursive: true }).then(() => undefined));
  await fn(parent);
}

/** Extract the value for a CLI flag (`--flag value` or `--flag=value`). */
export function getCliFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === flag) {
      return i + 1 < args.length ? args[i + 1] : undefined;
    }
    if (token.startsWith(`${flag}=`)) {
      return token.slice(flag.length + 1);
    }
  }
  return undefined;
}

/** Resolve a scoped string configuration value with precedence `option > env > workspace > global`. */
export function resolveScopedValue<T>(
  sources: {
    option?: string;
    env?: string;
    workspace?: unknown;
    global?: unknown;
  },
  labels: { option: string; env: string },
  parse: (raw: string, sourceLabel: string) => T,
): { value?: T; source?: ScopedConfigSource } {
  const entries: Array<{ raw: unknown; source: ScopedConfigSource; label: string }> = [
    { raw: sources.option, source: "option", label: labels.option },
    { raw: sources.env, source: "env", label: labels.env },
    { raw: sources.workspace, source: "workspace", label: "config workspace" },
    { raw: sources.global, source: "global", label: "config globale" },
  ];
  for (const entry of entries) {
    const trimmed = typeof entry.raw === "string" ? entry.raw.trim() : "";
    if (trimmed) {
      return { value: parse(trimmed, entry.label), source: entry.source };
    }
  }
  return {};
}
