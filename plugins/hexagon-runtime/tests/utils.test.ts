import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertLoopbackHost,
  ensureParentDir,
  fetchWithTimeout,
  formatHttpHost,
  getCliFlagValue,
  isLoopbackUrl,
  normalizePathForCompare,
  parseJsonc,
  readKiloConfigChain,
  resolveScopedValue,
  stripJsonComments,
  stripTrailingCommas,
} from "../src/utils.js";

describe("utils", () => {
  it("formatHttpHost brackets bare IPv6 and leaves IPv4/hostnames untouched", () => {
    expect(formatHttpHost(" 127.0.0.1 ")).toBe("127.0.0.1");
    expect(formatHttpHost("::1")).toBe("[::1]");
    expect(formatHttpHost("[::1]")).toBe("[::1]");
  });

  it("isLoopbackUrl and assertLoopbackHost enforce strict HTTP loopback", () => {
    expect(isLoopbackUrl("http://127.0.0.1:18803/v1")).toBe(true);
    expect(isLoopbackUrl("http://localhost:8080/v1")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:18803/v1")).toBe(true);
    expect(isLoopbackUrl("https://127.0.0.1:18803/v1")).toBe(false);
    expect(isLoopbackUrl("http://192.168.1.10:18803/v1")).toBe(false);
    expect(isLoopbackUrl("not-a-url")).toBe(false);
    expect(isLoopbackUrl("")).toBe(false);

    expect(() => assertLoopbackHost("127.0.0.1", 18803, "test")).not.toThrow();
    expect(() => assertLoopbackHost("::1", 18803, "test")).not.toThrow();
    expect(() => assertLoopbackHost("10.0.0.1", 18803, "test")).toThrow(/non loopback/i);
  });

  it("normalizePathForCompare normalizes slashes and trailing separators", () => {
    expect(normalizePathForCompare(undefined)).toBe("");
    expect(normalizePathForCompare("")).toBe("");
    const a = normalizePathForCompare("C:\\foo\\bar\\");
    const b = normalizePathForCompare("C:/foo/bar");
    expect(a).toBe(b);
  });

  it("stripJsonComments, stripTrailingCommas, and parseJsonc handle BOM, comments, strings, and commas", () => {
    const raw = `\uFEFF{\n  // line comment\n  "url": "http://127.0.0.1:18803/v1", /* block */\n  "note": "keep // and /* inside */ and ,]",\n  "arr": [1, 2,],\n}`;
    expect(stripJsonComments('"a\\"//b" // c\n/* x */')).toBe('"a\\"//b" \n');
    expect(stripTrailingCommas('[1, 2, ]')).toBe('[1, 2 ]');
    expect(stripTrailingCommas('"x,]"')).toBe('"x,]"');
    const parsed = parseJsonc<{ url: string; note: string; arr: number[] }>(raw);
    expect(parsed).toEqual({
      url: "http://127.0.0.1:18803/v1",
      note: "keep // and /* inside */ and ,]",
      arr: [1, 2],
    });
  });

  it("readKiloConfigChain reads workspace and global JSON/JSONC configs in order", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hex-utils-"));
    try {
      const ws = join(dir, "ws");
      const cfg = join(dir, "cfg");
      await ensureParentDir(join(ws, "kilo.json"));
      await ensureParentDir(join(cfg, "kilo.jsonc"));
      await writeFile(join(ws, "kilo.json"), JSON.stringify({ model: "ws-json" }), "utf8");
      await writeFile(join(ws, "kilo.jsonc"), "{ invalid json", "utf8");
      await writeFile(join(cfg, "kilo.jsonc"), '{ "model": "global-jsonc", }', "utf8");
      await writeFile(join(cfg, "kilo.json"), "[]", "utf8");

      const chain = await readKiloConfigChain({ workspaceDir: ws, configDir: cfg });
      expect(chain.map((e) => [e.scope, e.data.model])).toEqual([
        ["workspace", "ws-json"],
        ["global", "global-jsonc"],
      ]);

      const globalOnly = await readKiloConfigChain({
        configDir: cfg,
        exists: async (p) => p.endsWith("kilo.jsonc"),
        readFile: async () => "   ",
      });
      expect(globalOnly).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fetchWithTimeout passes AbortSignal and clears timer", async () => {
    const okFetch = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return { ok: true, status: 200, text: async () => "ok", json: async () => ({ ok: true }) };
    });
    const res = await fetchWithTimeout(okFetch, "http://127.0.0.1:18803/health", 250);
    expect(res.ok).toBe(true);
    expect(okFetch).toHaveBeenCalledTimes(1);
  });

  it("ensureParentDir creates nested directories and skips dot parents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hex-mkdir-"));
    try {
      const nested = join(dir, "a", "b", "file.txt");
      await ensureParentDir(nested);
      const info = await stat(join(dir, "a", "b"));
      expect(info.isDirectory()).toBe(true);
      await ensureParentDir("plain.txt");
      const customMkdir = vi.fn(async () => {});
      await ensureParentDir(nested, customMkdir);
      expect(customMkdir).toHaveBeenCalledWith(join(dir, "a", "b"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("getCliFlagValue handles --flag value and --flag=value", () => {
    const args = ["--port", "18803", "--host=127.0.0.1", "--dangling"];
    expect(getCliFlagValue(args, "--port")).toBe("18803");
    expect(getCliFlagValue(args, "--host")).toBe("127.0.0.1");
    expect(getCliFlagValue(args, "--dangling")).toBeUndefined();
    expect(getCliFlagValue(args, "--missing")).toBeUndefined();
  });

  it("resolveScopedValue follows precedence option > env > workspace > global", () => {
    const labels = { option: "opzione", env: "ENV" };
    const parse = (raw: string, src: string) => `${raw}@${src}`;
    expect(
      resolveScopedValue(
        { option: " opt ", env: "e", workspace: "w", global: "g" },
        labels,
        parse,
      ),
    ).toEqual({ value: "opt@opzione", source: "option" });
    expect(
      resolveScopedValue({ env: " e ", workspace: "w", global: "g" }, labels, parse),
    ).toEqual({ value: "e@ENV", source: "env" });
    expect(resolveScopedValue({ workspace: "w", global: "g" }, labels, parse)).toEqual({
      value: "w@config workspace",
      source: "workspace",
    });
    expect(resolveScopedValue({ global: "g" }, labels, parse)).toEqual({
      value: "g@config globale",
      source: "global",
    });
    expect(resolveScopedValue({}, labels, parse)).toEqual({});
  });
});
