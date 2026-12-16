/**
 * dsh-tools — DSH 工具面静态打包（调查报告第 12.1.2 节 Phase 1）
 *
 * 打包对象：web_search / web_fetch（DeepSeek Search & Fetch API）、
 *          grep / glob（ripgrep）、todo_write（整表任务清单，会话内持久）。
 * 渐进式披露：全部 exposure "deferred" + namespace "dsh-tools"，
 *          由内置 tool_search 按需发现并激活（tool_search 默认关闭，
 *          本扩展在 session_start 时自动激活它，幂等、不进变更事件）。
 * 凭证：DEEPSEEK_API_KEY 环境变量，或 ~/.pi/agent/auth.json 的 deepseek.key。
 *
 * 设计出处：F:/随笔集/完全自由的异世界之旅/04_工具/dsh_tool_router 的教训
 *   （激活状态持久化到会话、不在变更事件里调和、精确名快速路径）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------- 常量 ----------

const NS = {
  name: "dsh-tools",
  description:
    "DSH-packaged tools: DeepSeek web search/fetch, ripgrep-backed grep/glob, session todo list",
  instructions:
    "web_search takes multiple queries in one call. grep/glob shell out to ripgrep and respect .gitignore. todo_write replaces the whole task list (pending/in_progress/completed) and persists it in the session.",
};

const DS_BASE = "https://api.deepseek.com/v1/tools";
const DS_TIMEOUT_MS = 30_000;
const SEARCH_MAX_QUERIES = 4;
const SEARCH_COUNT_PER_QUERY = 5;
const SUMMARY_CAP = 600;
const FETCH_CAP = 40_000;
const RG_MAX_LINES = 200;
const RG_TIMEOUT_MS = 30_000;
const GLOB_MAX = 500;

// ---------- 凭证 ----------

function resolveDeepSeekKey(): string | undefined {
  const env = process.env.DEEPSEEK_API_KEY;
  if (env && env.trim()) return env.trim();
  try {
    const auth = JSON.parse(
      readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"),
    );
    const k = auth?.deepseek?.key;
    if (typeof k === "string" && k.trim()) return k.trim();
  } catch {
    /* fall through */
  }
  return undefined;
}

// ---------- 小工具 ----------

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

function err(t: string) {
  return { content: [{ type: "text" as const, text: t }], details: { error: t } };
}

function cap(s: string, n: number, note: string): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `\n…[${note}]`;
}

async function dsPost(pathname: string, body: unknown): Promise<{ status: number; json: any; raw: string }> {
  const key = resolveDeepSeekKey();
  if (!key) throw new Error("no DeepSeek credential: set DEEPSEEK_API_KEY or store deepseek.key in ~/.pi/agent/auth.json");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DS_TIMEOUT_MS);
  try {
    const r = await fetch(`${DS_BASE}/${pathname}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const raw = await r.text();
    let json: any;
    try { json = JSON.parse(raw); } catch { json = undefined; }
    return { status: r.status, json, raw };
  } finally {
    clearTimeout(timer);
  }
}

function runRg(args: string[], cwd?: string): Promise<{ code: number | null; out: string; errOut: string; signal?: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("rg", args, { cwd: cwd || process.cwd(), windowsHide: true });
    } catch (e: any) {
      resolve({ code: null, out: "", errOut: String(e?.message || e) });
      return;
    }
    let out = "";
    let errOut = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, RG_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { errOut += d; });
    child.on("error", (e: any) => {
      clearTimeout(timer);
      resolve({ code: null, out, errOut: errOut || String(e?.message || e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, errOut, signal: timedOut ? "timeout" : undefined });
    });
  });
}

function limitLines(out: string, max: number): { body: string; truncated: boolean } {
  const lines = out.split("\n").filter((l, i, a) => !(l === "" && i === a.length - 1));
  if (lines.length <= max) return { body: lines.join("\n"), truncated: false };
  return { body: lines.slice(0, max).join("\n"), truncated: true };
}

// ---------- todo 状态（会话内持久 + 分支恢复） ----------

interface TodoItem { content: string; status: "pending" | "in_progress" | "completed"; }

const TODO_ENTRY = "dsh-todos";

function renderTodos(todos: TodoItem[]): string {
  if (!todos.length) return "(empty task list)";
  const mark = { pending: "[ ]", in_progress: "[>]", completed: "[x]" } as const;
  return todos.map((t, i) => `${i + 1}. ${mark[t.status]} ${t.content}`).join("\n");
}

// ---------- 扩展主体 ----------

export default function dshTools(pi: ExtensionAPI) {
  let currentTodos: TodoItem[] = [];
  let searchActivated = false;

  pi.on("session_start", async (_event, ctx) => {
    // 1) 从会话分支恢复 todo 清单（router 教训：状态从日志重建，不只活内存）
    try {
      const branch = ctx.sessionManager.getBranch();
      for (const e of branch) {
        if (e?.customType === TODO_ENTRY && Array.isArray(e?.data?.todos)) {
          currentTodos = e.data.todos;
        }
      }
    } catch { /* best effort */ }

    // 2) 幂等激活内置 tool_search（deferred 工具的发现入口；默认关闭）。
    //    只在 session_start 做一次，不进任何工具变更事件（router 反馈环教训）。
    if (!searchActivated) {
      searchActivated = true;
      try {
        const active = pi.getActiveTools();
        if (!active.includes("tool_search")) {
          pi.setActiveTools([...new Set([...active, "tool_search"])]);
        }
      } catch { /* tool_search 不可用时静默：deferred 工具仍可经 codemode 脚本调用 */ }
    }
  });

  // ---------- web_search ----------
  pi.registerTool({
    name: "web_search",
    label: "Web Search (DSH)",
    description:
      "Search the web for current information via the DeepSeek Search API. Multiple queries in one call (max 4). Results include title, url, site, date and a capped summary.",
    promptSnippet: "Search the web for current information when the active tools cannot answer it",
    promptGuidelines: [
      "Use web_search (find it with tool_search) when a task needs current web information.",
    ],
    parameters: Type.Object({
      queries: Type.Array(Type.String({ description: "One search query" }), {
        description: `1-${SEARCH_MAX_QUERIES} queries; searched in one call`,
      }),
    }),
    exposure: "deferred",
    namespace: NS,
    async execute(_toolCallId, params: { queries: string[] }) {
      const queries = (params.queries || []).map((q) => String(q).trim()).filter(Boolean).slice(0, SEARCH_MAX_QUERIES);
      if (!queries.length) return err("web_search: queries must contain at least one non-empty string");
      const blocks: string[] = [];
      try {
        for (let i = 0; i < queries.length; i++) {
          if (i > 0) await new Promise((r) => setTimeout(r, 220)); // 5 QPS 账号级限速，保守间隔
          const { status, json, raw } = await dsPost("search", {
            query: queries[i],
            count: SEARCH_COUNT_PER_QUERY,
            need_content: false,
          });
          if (status !== 200 || !json?.results) {
            blocks.push(`## Query: ${queries[i]}\n[error] HTTP ${status}: ${cap(raw, 300, "truncated")}`);
            continue;
          }
          const results = json.results;
          if (!results.length) { blocks.push(`## Query: ${queries[i]}\n(no results)`); continue; }
          const lines = [`## Query: ${queries[i]}`];
          results.forEach((r: any, idx: number) => {
            const date = r.date ? ` (${String(r.date).slice(0, 10)})` : "";
            const site = r.site_name ? ` — ${r.site_name}` : "";
            lines.push(`${idx + 1}. ${r.title || "(untitled)"}${site}${date}\n   ${r.url || ""}`);
            const summary = String(r.summary ?? r.snippet ?? "").replace(/\s+/g, " ").trim();
            if (summary) lines.push(`   ${cap(summary, SUMMARY_CAP, "summary truncated")}`);
          });
          blocks.push(lines.join("\n"));
        }
        return text(blocks.join("\n\n"));
      } catch (e: any) {
        return err(`web_search failed: ${e?.message || e}`);
      }
    },
  });

  // ---------- web_fetch ----------
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch (DSH)",
    description:
      "Fetch an HTTP(S) URL via the DeepSeek Fetch API and return the page as Markdown text (capped at 40k chars).",
    promptSnippet: "Fetch a specific URL and read its content as text",
    parameters: Type.Object({
      url: Type.String({ description: "Absolute HTTP(S) URL to fetch" }),
    }),
    exposure: "deferred",
    namespace: NS,
    async execute(_toolCallId, params: { url: string }) {
      const url = String(params.url || "").trim();
      if (!/^https?:\/\//i.test(url)) return err("web_fetch: url must be an absolute http(s) URL");
      try {
        const { status, json, raw } = await dsPost("fetch", { url });
        if (status !== 200) {
          return err(`web_fetch: HTTP ${status} from DeepSeek Fetch API (target yielded no usable content?): ${cap(raw, 300, "truncated")}`);
        }
        const content = typeof json?.content === "string" ? json.content : raw;
        if (!content.trim()) return err("web_fetch: empty content");
        return text(cap(content.trim(), FETCH_CAP, "content truncated, total " + content.length + " chars"));
      } catch (e: any) {
        return err(`web_fetch failed: ${e?.message || e}`);
      }
    },
  });

  // ---------- grep ----------
  pi.registerTool({
    name: "grep",
    label: "Grep (ripgrep)",
    description:
      "Search file contents with a ripgrep regular expression. Returns file:line:content matches (capped at 200 lines). Respects .gitignore.",
    promptSnippet: "Search file contents with ripgrep regex",
    parameters: Type.Object({
      pattern: Type.String({ description: "ripgrep regex pattern" }),
      path: Type.Optional(Type.String({ description: "Directory or file to search (default: cwd)" })),
      include: Type.Optional(Type.String({ description: "Glob filter for file names, e.g. *.ts" })),
    }),
    exposure: "deferred",
    namespace: NS,
    async execute(_toolCallId, params: { pattern: string; path?: string; include?: string }) {
      const pattern = String(params.pattern || "");
      if (!pattern) return err("grep: pattern is required");
      const args = ["--line-number", "--no-heading", "--color=never", "--max-columns=240"];
      if (params.include) args.push("-g", String(params.include));
      args.push("--", pattern, params.path ? String(params.path) : ".");
      const { code, out, errOut, signal } = await runRg(args);
      if (signal === "timeout") return err(`grep: timed out after ${RG_TIMEOUT_MS / 1000}s`);
      if (code === null) return err(`grep: failed to run ripgrep (is rg on PATH?): ${errOut.slice(0, 300)}`);
      if (code === 1) return text(`no matches for /${pattern}/`);
      if (code !== 0) return err(`grep: rg exit ${code}: ${cap(errOut, 400, "truncated")}`);
      const { body, truncated } = limitLines(out, RG_MAX_LINES);
      return text(truncated ? body + `\n…[truncated at ${RG_MAX_LINES} lines; narrow the pattern or path]` : body);
    },
  });

  // ---------- glob ----------
  pi.registerTool({
    name: "glob",
    label: "Glob (ripgrep --files)",
    description:
      "Find files whose paths match a glob pattern (ripgrep --files --glob). Respects .gitignore and skips hidden files. Capped at 500 paths.",
    promptSnippet: "Find files by path glob pattern",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern, e.g. *.md or src/**/*.ts" }),
      path: Type.Optional(Type.String({ description: "Root directory (default: cwd)" })),
    }),
    exposure: "deferred",
    namespace: NS,
    async execute(_toolCallId, params: { pattern: string; path?: string }) {
      const pattern = String(params.pattern || "");
      if (!pattern) return err("glob: pattern is required");
      const args = ["--files", "--glob", pattern, params.path ? String(params.path) : "."];
      const { code, out, errOut, signal } = await runRg(args);
      if (signal === "timeout") return err(`glob: timed out after ${RG_TIMEOUT_MS / 1000}s`);
      if (code === null) return err(`glob: failed to run ripgrep (is rg on PATH?): ${errOut.slice(0, 300)}`);
      if (code === 1) return text("no files matched");
      if (code !== 0) return err(`glob: rg exit ${code}: ${cap(errOut, 400, "truncated")}`);
      const lines = out.split("\n").filter(Boolean);
      if (!lines.length) return text("no files matched");
      if (lines.length <= GLOB_MAX) return text(lines.join("\n"));
      return text(lines.slice(0, GLOB_MAX).join("\n") + `\n…[truncated at ${GLOB_MAX} paths]`);
    },
  });

  // ---------- todo_write ----------
  pi.registerTool({
    name: "todo_write",
    label: "Todo Write (DSH)",
    description:
      "Record and update the task list to plan multi-step work. Whole-list rewrite: submit the COMPLETE list each time (statuses: pending, in_progress, completed). The list persists in the session across turns and resumes.",
    promptSnippet: "Maintain a session-persistent task list for multi-step work",
    parameters: Type.Object({
      todos: Type.Array(
        Type.Object({
          content: Type.String({ description: "Task description" }),
          status: Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("completed"),
          ]),
        }),
        { description: "The complete task list (whole-list rewrite)" },
      ),
    }),
    exposure: "deferred",
    namespace: NS,
    async execute(_toolCallId, params: { todos: TodoItem[] }) {
      const todos = (params.todos || [])
        .filter((t) => t && typeof t.content === "string" && t.content.trim())
        .map((t) => ({ content: t.content.trim(), status: t.status }))
        .slice(0, 100);
      currentTodos = todos;
      try {
        pi.appendEntry(TODO_ENTRY, { todos, at: Date.now() });
      } catch { /* 持久化失败不阻塞：内存态仍在 */ }
      const done = todos.filter((t) => t.status === "completed").length;
      return text(
        `Task list updated (${done}/${todos.length} completed):\n${renderTodos(todos)}`,
      );
    },
  });
}
