/**
 * freehand — 移植 microsoft/FreeHand 的三个小机制（pi 扩展版）。
 *
 * 出处：github.com/microsoft/FreeHand（MIT），核心参考 runtime/agent.py 的
 * status_line()、transcript 编辑采纳/回滚，以及"拒绝即反馈"的错误处理。
 * 这里只移植机制，不移植 UI（meter.py 的 slam 动画留在人家那边）。
 *
 * 增量记录：
 *   [机制三 ✅] 每轮结束把一行文本状态（turn / context / tokens / cost / elapsed）
 *       作为 custom_message 喂回模型。Freehand 用 developer message，pi 用
 *       custom_message（display: false，只进模型上下文，不占聊天界面）。
 *   [机制二 ✅] 可编辑上下文：`context` 工具（list / drop / replace）。Freehand 的
 *       "transcript.json + 哈希采纳"在 pi 里的原生对应物是 context_edit 条目：
 *       append-only、最新编辑生效、原始历史不动。工具把编辑排队，turn_end 边界
 *       冲刷成条目，下一个 LLM 请求即见新上下文。
 *       校验规则来自 pi 自己的教训（agent-session.js #11227）：unpaired tool
 *       result 会让下一次请求失败，所以 drop 必须做 assistant<->toolResult 配对
 *       闭包；另外会话必须以 user 消息开头，第一条 user 只能 replace 不能 drop。
 *   [机制一 ✅] last_good + 拒绝即反馈：
 *     - 原始内容快照进 editLog（append-only 的 pi 里，"last good" 就是原始条目本身，
 *       回滚 = 追加一条 replacement=原始内容的 context_edit，最新编辑生效）。
 *     - after_provider_response 盯 400/422（内容 schema 拒绝，不可重试）；2xx 把
 *       已提交编辑标记为"已接受"（= last good 前移）。
 *     - agent_end 里从 stopReason=error 的 assistant 消息提取 errorMessage，作为
 *       Freehand "把 API 错误原文喂回模型" 的对应物。
 *     - agent_before_settle（outcome=error 仍会到达的最终边界）：有未接受编辑且
 *       被拒绝 → 提交回滚编辑 + 错误说明 custom_message + continue:true 立即重试。
 *       每轮拒绝最多自动回滚一次，防止回滚后仍 400 的死循环。
 *   [修复 ✅] pi -p（text 模式）只在“投影后最后一条消息是 assistant”时才打印
 *       （print-mode.js 的 lastMessage?.role === "assistant"）。状态行/拒绝说明是
 *       追加在 assistant 之后的 custom_message（投影为 role:"custom"），会把最终
 *       回复挤出投影，导致 -p 的 stdout 变空。修法：最终 settle（无 continue）且
 *       ctx.mode === "print" 时，用 context_edit（replacement:null）把尾部这些
 *       custom_message 从投影中省略——运行已结束，对模型上下文无影响；TUI/RPC/JSON
 *       不受影响。反馈-only 分支的说明改用 custom 条目（不进投影，天然安全）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const STATUS_CUSTOM_TYPE = "freehand-status";
const REJECTION_CUSTOM_TYPE = "freehand-rejection";
const CLOCK_CUSTOM_TYPE = "freehand-clock";
const ENV_CACHE_CUSTOM_TYPE = "freehand-env-cache";
const CONTEXT_TOOL = "context";

/** 状态行是否同时显示给用户（false = 只进模型上下文，界面干净）。 */
const DISPLAY_STATUS = false;

/** list 最多展示的条目数（从新到旧）。 */
const LIST_LIMIT = 300;
/** 预览截断长度。 */
const PREVIEW_CHARS = 100;

interface ClockData {
  t0: number;
}

interface PendingEdit {
  targetId: string;
  /** null = 从上下文省略；否则替换内容。 */
  replacement: { content: string } | null;
  /** 给人看的说明，进工具返回值。 */
  note: string;
}

/** 已提交的上下文编辑及其原始内容快照（机制一的 last_good 数据）。 */
interface EditLogEntry {
  targetId: string;
  /** 编辑前的原始结构化内容（回滚时原样恢复）。 */
  originalContent: unknown;
  /** true = 承载它的请求已被 API 接受（成为新的 last good）。 */
  accepted: boolean;
}

interface VisibleEntry {
  id: string;
  kind: "user" | "assistant" | "toolResult" | "custom";
  /** 所属轮次（按 assistant 消息计数；之前的算 0）。 */
  turn: number;
  /** 可见文本（替换已应用后的）。 */
  text: string;
  /** 是否已有生效的替换编辑。 */
  edited: boolean;
  /** assistant 消息里的 tool call id 列表。 */
  toolCallIds: string[];
  /** toolResult 消息对应的 tool call id。 */
  toolCallId?: string;
  /** 条目在会话文件里的 parentId（用来定位 toolResult 的 assistant）。 */
  entryParentId: string | null;
}

// ---------- 文本提取 ----------

function contentToText(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content);
  const parts: string[] = [];
  for (const block of content) {
    if (block == null || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string; name?: string };
    if (b.type === "text") parts.push(b.text ?? "");
    else if (b.type === "image") parts.push("[image]");
    else if (b.type === "toolCall") parts.push(`[toolCall ${b.name ?? ""}]`);
    else if (b.type === "thinking") parts.push("[thinking]");
  }
  return parts.join("\n");
}

function preview(text: string, limit = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

function fmtChars(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

// ---------- 可见上下文收集 ----------

/**
 * 收集当前模型可见的上下文条目（compaction 之后、编辑生效后的）。
 * 与 pi 的 buildSessionProjection 同口径：最新 context_edit 生效，
 * replacement === null 的条目不可见。
 */
function collectVisibleEntries(ctx: any): VisibleEntry[] {
  const branch = ctx.sessionManager.getBranch();
  const edits = new Map<string, { replacement: { content: unknown } | null }>();
  for (const entry of branch) {
    if (entry.type === "context_edit") edits.set(entry.targetId, entry);
  }
  const byId = new Map<string, any>();
  for (const entry of branch) byId.set(entry.id, entry);

  const contextEntries = ctx.sessionManager.buildContextEntries();
  const out: VisibleEntry[] = [];
  let turn = 0;
  for (const entry of contextEntries) {
    const edit = edits.get(entry.id);
    if (edit && edit.replacement === null) continue; // 已被省略
    if (entry.type === "message") {
      const message = entry.message as { role?: string; content?: unknown; toolCallId?: string };
      const role = message.role;
      if (role === "assistant") turn += 1;
      if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
      const visible = edit ? contentToText(edit.replacement.content) : contentToText(message.content);
      const toolCallIds: string[] = [];
      if (role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content as unknown[]) {
          if (block && typeof block === "object" && (block as { type?: string }).type === "toolCall") {
            const id = (block as { id?: string }).id;
            if (id) toolCallIds.push(id);
          }
        }
      }
      out.push({
        id: entry.id,
        kind: role as VisibleEntry["kind"],
        turn,
        text: visible,
        edited: edit != null,
        toolCallIds,
        toolCallId: role === "toolResult" ? message.toolCallId : undefined,
        entryParentId: entry.parentId ?? null,
      });
    } else if (entry.type === "custom_message") {
      const visible = edit ? contentToText(edit.replacement.content) : contentToText(entry.content);
      out.push({
        id: entry.id,
        kind: "custom",
        turn,
        text: visible,
        edited: edit != null,
        toolCallIds: [],
        entryParentId: entry.parentId ?? null,
      });
    }
  }
  return out;
}

/** toolResult 条目 -> 回答它的 assistant 条目 id（在可见集合内找）。 */
function assistantForToolResult(entries: VisibleEntry[], toolCallId: string): string | undefined {
  for (const entry of entries) {
    if (entry.kind === "assistant" && entry.toolCallIds.includes(toolCallId)) return entry.id;
  }
  return undefined;
}

/**
 * drop 集合的配对闭包：assistant 带 tool calls 被 drop，则其 tool results 必须一起
 * drop；tool result 被 drop，则其 assistant 必须一起 drop（若该 assistant 还有其他
 * 未 drop 的 results，则整个 assistant + 全部 results 都要进来）。迭代到不动点。
 * 返回闭包后的 id 集合；无法闭包时返回 null（说明会破坏配对）。
 */
function pairClosure(entries: VisibleEntry[], seeds: string[]): Set<string> | null {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const set = new Set(seeds);
  for (let pass = 0; pass < 10; pass += 1) {
    let changed = false;
    for (const entry of entries) {
      if (!set.has(entry.id)) continue;
      if (entry.kind === "assistant") {
        for (const target of entries) {
          if (target.kind === "toolResult" && target.toolCallId && entry.toolCallIds.includes(target.toolCallId) && !set.has(target.id)) {
            set.add(target.id);
            changed = true;
          }
        }
      } else if (entry.kind === "toolResult" && entry.toolCallId) {
        const assistantId = assistantForToolResult(entries, entry.toolCallId);
        if (assistantId && !set.has(assistantId)) {
          set.add(assistantId);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  // 校验：assistant 的每个 toolCall 要么 result 也在集合里，要么该 call 不存在
  for (const entry of entries) {
    if (entry.kind === "assistant" && set.has(entry.id)) {
      for (const target of entries) {
        if (target.kind === "toolResult" && target.toolCallId && entry.toolCallIds.includes(target.toolCallId) && !set.has(target.id)) {
          return null; // assistant 被 drop 但其 result 留下了——不可能发生（闭包已加入），防御性返回
        }
      }
    }
    if (entry.kind === "toolResult" && set.has(entry.id) && entry.toolCallId) {
      const assistantId = assistantForToolResult(entries, entry.toolCallId);
      if (assistantId && !set.has(assistantId)) return null;
    }
  }
  return set;
}

// ---------- env-facts（原 env-facts.js 物理合并，freehand 式加固） ----------
//
// 加固 1（持久化）：env 缓存经 custom 条目落盘（复用 freehand-clock 模式）。
//   resume 后 "As of" 仍字节级稳定，pi 的 section diff 无补丁可打；原纯内存
//   Map 在进程重启后变冷，首次运行会重新渲染新时间戳、白白 patch 一次。
// 加固 2（错误可见）：会失败的事实（pi_version/git_branch/cwd/platform）失败时
//   渲染 "(unavailable: 原因)" 而非静默省略——模型能区分"不是仓库"和"git
//   坏了"。合法可选（thinking_level/session_name 未设置）仍静默省略。

type EnvCache = { key: string; text: string };
let envCache: Map<string, EnvCache> = new Map();
let persistedEnvSeed: EnvCache | undefined; // session_start 时从持久化条目恢复的种子
let piVersion: string | undefined;
let piVersionResolved = false;

async function getGitBranch(cwd: string): Promise<{ branch?: string; unavailable?: string }> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
      { cwd, windowsHide: true, timeout: 5000 },
    );
    const branch = stdout.trim();
    return branch.length > 0 ? { branch } : { unavailable: "detached HEAD" };
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    if (/not a git repository/i.test(msg)) return { unavailable: "not a git repository" };
    if (/ENOENT/i.test(msg)) return { unavailable: "git unavailable" };
    if (/timeout/i.test(msg)) return { unavailable: "probe timeout" };
    return { unavailable: `probe failed: ${msg.slice(0, 60)}` };
  }
}

async function getPiVersion(): Promise<string | undefined> {
  if (piVersionResolved) return piVersion;
  piVersionResolved = true;
  try {
    const mod = await import("@earendil-works/pi-coding-agent");
    if (typeof (mod as any).VERSION === "string" && (mod as any).VERSION.length > 0)
      piVersion = (mod as any).VERSION;
  } catch {
    // 失败原因由调用方渲染为 unavailable 标记（加固 2）
  }
  return piVersion;
}

async function collectEnvFacts(ctx: any): Promise<Record<string, string>> {
  const facts: Record<string, string> = {};
  try {
    facts.cwd = JSON.stringify(ctx.cwd);
  } catch {
    facts.cwd = "(unavailable: serialization failed)";
  }
  try {
    facts.platform = `${process.platform}/${process.arch}`;
  } catch {
    facts.platform = "(unavailable)";
  }
  const version = await getPiVersion();
  facts.pi_version = version ?? "(unavailable: import failed)";
  const br = await getGitBranch(ctx.cwd);
  facts.git_branch = br.branch ?? `(unavailable: ${br.unavailable})`;
  try {
    if (typeof ctx.thinkingLevel === "string" && ctx.thinkingLevel.length > 0)
      facts.thinking_level = ctx.thinkingLevel;
  } catch {}
  try {
    const name = ctx.sessionManager?.getSessionName?.();
    if (typeof name === "string" && name.length > 0) facts.session_name = name;
  } catch {}
  try {
    facts.session = String(ctx.sessionManager.getSessionId());
  } catch {}
  return facts;
}

function formatEnv(facts: Record<string, string>, asOf: string): string {
  const lines = Object.entries(facts).map(([key, value]) => `${key}: ${value}`);
  return `As of ${asOf}\n${lines.join("\n")}`;
}

async function renderEnv(pi: ExtensionAPI, ctx: any): Promise<string> {
  let sessionId: string;
  try {
    sessionId = ctx.sessionManager?.getSessionId();
  } catch {
    return ""; // 无 session id → 无稳定缓存键，跳过注入
  }
  const facts = await collectEnvFacts(ctx);
  const key = JSON.stringify(facts);
  let cached = envCache.get(sessionId);
  if (!cached && persistedEnvSeed) {
    // resume 种子：事实未变则直接复用持久化文本（As-of 字节级稳定）
    cached = persistedEnvSeed;
    envCache.set(sessionId, cached);
  }
  if (cached === undefined || cached.key !== key) {
    cached = { key, text: formatEnv(facts, new Date().toISOString()) };
    envCache.set(sessionId, cached);
    pi.appendEntry(ENV_CACHE_CUSTOM_TYPE, cached); // 加固 1：持久化
  }
  return cached.text;
}

// ---------- 扩展主体 ----------

export default function (pi: ExtensionAPI) {
  // 会话计时起点。resume 时从持久化的 custom 条目恢复，保持 Freehand 的
  // "elapsed 是整个会话的" 语义（meta.elapsed_s 的对应物）。
  let t0 = Date.now();
  // context 工具排队的编辑，turn_end 边界冲刷成 context_edit 条目。
  const pendingEdits: PendingEdit[] = [];
  // 机制一状态：已提交编辑的日志（含原始内容快照）、最近一次拒绝、回滚计数。
  const editLog: EditLogEntry[] = [];
  let rejectedStatus: number | null = null;
  let lastErrorText: string | null = null;
  let rollbackCount = 0;
  let warnLevel = 0; // 0=未预警 1=已过70% 2=已过85%；降到60%以下复位，允许再次预警

  pi.on("session_start", async (_event, ctx) => {
    pendingEdits.length = 0; // 跨会话/ resume 不残留
    editLog.length = 0;
    rejectedStatus = null;
    lastErrorText = null;
    rollbackCount = 0;
    warnLevel = 0;
    envCache = new Map(); // env-facts 缓存随会话重建（加固 1：从持久化条目恢复）
    persistedEnvSeed = undefined;
    const entries = ctx.sessionManager.getEntries();
    let persisted: number | undefined;
    let lastEnv: EnvCache | undefined;
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === CLOCK_CUSTOM_TYPE) {
        const data = entry.data as ClockData | undefined;
        if (data && typeof data.t0 === "number") persisted = data.t0;
      }
      if (entry.type === "custom" && entry.customType === ENV_CACHE_CUSTOM_TYPE) {
        const data = entry.data as EnvCache | undefined;
        if (data && typeof data.key === "string" && typeof data.text === "string") lastEnv = data;
      }
    }
    if (typeof persisted === "number") {
      t0 = persisted;
    } else {
      t0 = Date.now();
      pi.appendEntry(CLOCK_CUSTOM_TYPE, { t0 } satisfies ClockData);
    }
    if (lastEnv) persistedEnvSeed = lastEnv;
  });

  // ---------- env-facts：环境事实注入（before_agent_start） ----------

  pi.on("before_agent_start", async (event, ctx) => {
    const text = await renderEnv(pi, ctx);
    const sections = event.systemPromptOptions.sections;
    if (text) sections.env = text;
    else delete sections.env;
  });

  // ---------- 机制三：每轮状态行 ----------

  pi.on("turn_end", async (event, ctx) => {
    const drafts: any[] = [...event.entries];

    // 1) 状态行（机制三）
    const branch = ctx.sessionManager.getBranch();
    let turns = 0;
    let input = 0;
    let cached = 0;
    let output = 0;
    let cost = 0;
    let lastRequestTokens = 0;
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const message = entry.message as { role?: string; usage?: any };
      if (message.role !== "assistant") continue;
      turns += 1;
      const usage = message.usage;
      if (!usage) continue;
      input += usage.input ?? 0;
      cached += usage.cacheRead ?? 0;
      output += usage.output ?? 0;
      cost += usage.cost?.total ?? 0;
      // 最后一次请求的真实输入规模（pi 口径：input 不含 cache 读取）。
      const req = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      if (req > 0) lastRequestTokens = req;
    }
    const usage = ctx.getContextUsage();
    const contextTokens = usage?.tokens ?? (lastRequestTokens || undefined);
    const window = usage?.contextWindow;
    const fmt = (n: number) => n.toLocaleString("en-US");
    const contextPart =
      contextTokens != null
        ? `context ${fmt(contextTokens)}${window ? ` / ${fmt(window)}` : ""} tokens`
        : "context ?";
    const costPart = cost > 0 ? ` | $${cost.toFixed(2)}` : "";
    // 主动预警（改进版）：填充率越过阈值时注入行动指令，而不只是裸数字。
    // 红队题复测的动机：181 轮 0 次 context 调用——状态行只有数据没有触发器。
    let warnNote = "";
    if (contextTokens != null && window != null && window > 0) {
      const fill = contextTokens / window;
      if (fill >= 0.85 && warnLevel < 2) {
        warnLevel = 2;
        warnNote =
          " | 🔴 context 85%+：自动压缩在即（旧内容将被摘要替代）——立即 write 关键发现落盘，然后用 context 工具 drop 已消化的条目（list 查 id），这是最后的无损窗口";
      } else if (fill >= 0.7 && warnLevel < 1) {
        warnLevel = 1;
        warnNote =
          " | ⚠️ context 70%+：建议把已消化内容 write 笔记落盘，再用 context 工具 drop 已读条目（list 查 id），避免压缩丢失细节";
      } else if (fill < 0.6 && warnLevel > 0) {
        warnLevel = 0; // drop/压缩后复位，下次爬升可再预警
      }
    }
    const line =
      `[harness] turn ${turns} | ${contextPart} | total in ${fmt(input)} (cached ${fmt(cached)}) ` +
      `out ${fmt(output)}${costPart} | ${((Date.now() - t0) / 60000).toFixed(1)} min elapsed${warnNote}`;
    drafts.push({
      type: "custom_message",
      customType: STATUS_CUSTOM_TYPE,
      content: line,
      display: DISPLAY_STATUS,
      details: {
        turn: turns,
        contextTokens: contextTokens ?? null,
        contextWindow: window ?? null,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        costUsd: cost,
        elapsedMin: (Date.now() - t0) / 60000,
      },
    });

    // 2) 冲刷 context 工具排队的编辑（机制二），并登记原始内容快照（机制一）。
    if (pendingEdits.length > 0) {
      const seen = new Map<string, PendingEdit>();
      for (const edit of pendingEdits) seen.set(edit.targetId, edit); // 同目标最后一条生效
      pendingEdits.length = 0;
      for (const edit of seen.values()) {
        const entry = ctx.sessionManager.getEntry(edit.targetId);
        const original =
          entry?.type === "message"
            ? (entry.message as { content?: unknown }).content
            : entry?.type === "custom_message"
              ? entry.content
              : undefined;
        editLog.push({ targetId: edit.targetId, originalContent: original, accepted: false });
        drafts.push({ type: "context_edit", targetId: edit.targetId, replacement: edit.replacement });
      }
    }

    return { entries: drafts };
  });

  // ---------- 机制一：拒绝检测与回滚 ----------

  pi.on("after_provider_response", (event) => {
    if (event.status >= 200 && event.status < 300) {
      // 请求被接受：承载它的编辑全部成为新的 last good，拒绝状态清零。
      rejectedStatus = null;
      lastErrorText = null;
      for (const entry of editLog) entry.accepted = true;
      rollbackCount = 0;
    } else if (event.status === 400 || event.status === 422) {
      // 内容 schema 拒绝（不可重试的那类），与 Freehand rejects_transcript_edit 的口径一致。
      rejectedStatus = event.status;
    }
  });

  pi.on("agent_end", (event) => {
    // 从失败的 assistant 消息提取 API 错误原文（after_provider_response 不带 body）。
    for (const message of event.messages) {
      if (message.role === "assistant" && message.stopReason === "error") {
        const text = (message as { errorMessage?: string }).errorMessage ?? "";
        if (text) lastErrorText = text;
      }
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const drafts: any[] = [...event.entries];
    let continueRun = false;

    // ---- 机制一：拒绝检测与回滚 ----
    const unaccepted = editLog.filter((entry) => !entry.accepted);
    const contextShapedError =
      lastErrorText != null &&
      /tool call|tool_result|unpaired|content|messages\[|input\[|invalid|schema/i.test(lastErrorText);
    const isRejection = rejectedStatus != null || (event.outcome === "error" && contextShapedError);
    const why =
      rejectedStatus != null
        ? `HTTP ${rejectedStatus}`
        : `the request failed with a context-shaped error`;

    if (isRejection && unaccepted.length > 0) {
      if (rollbackCount >= 1) {
        // 回滚后仍被拒绝：错误多半与编辑无关。只记录说明，不再自动回滚/重试（防死循环）。
        // 用 custom 条目（不进投影）：运行即将结束，模型本轮反正看不到；也不挤掉 -p 输出。
        drafts.push({
          type: "custom",
          customType: REJECTION_CUSTOM_TYPE,
          data: {
            phase: "feedback-only",
            why,
            error: (lastErrorText ?? "").slice(0, 1500),
            message:
              `the request was rejected again (${why}) after the context edits were already reverted. ` +
              `The problem is likely unrelated to your context edits.`,
          },
        });
      } else {
        // 回滚：对每个未接受的编辑追加一条 replacement=原始内容的编辑（最新编辑生效）。
        rollbackCount += 1;
        for (const entry of unaccepted) {
          drafts.push({
            type: "context_edit",
            targetId: entry.targetId,
            replacement: { content: entry.originalContent as any },
          });
          entry.accepted = true; // 回滚本身也算处理过，避免重复回滚
        }
        drafts.push({
          type: "custom_message",
          customType: REJECTION_CUSTOM_TYPE,
          display: false,
          content:
            `[harness] the API rejected the request after your context edits (${why}); ` +
            `the last accepted state was restored (reverted: ${unaccepted.map((entry) => entry.targetId).join(", ")}). ` +
            `If you still want to change the context, make a smaller edit. Error: ${(lastErrorText ?? "").slice(0, 1500)}`,
        });
        // continue: 立即用修复后的上下文再请求一次（canContinue 不成立时 pi 会拒绝并提示）。
        continueRun = true;
      }
    }

    // ---- pi -p 输出修复 ----
    // print 模式（text）只在“投影后最后一条消息是 assistant”时才打印（print-mode.js）。
    // 状态行/拒绝说明是追加在 assistant 消息之后的 custom_message，会把最终回复挤出投影。
    // 在最终 settle（无 continue）时用 context_edit 把它们从投影中省略：运行已结束，
    // 对模型无影响；仅 print 模式生效，TUI/RPC/JSON 保持原样。
    if (!continueRun && (ctx as { mode?: string }).mode === "print") {
      const branch = ctx.sessionManager.getBranch();
      let lastAssistantIdx = -1;
      for (let i = branch.length - 1; i >= 0; i -= 1) {
        const entry = branch[i] as { type?: string; message?: { role?: string } };
        if (entry.type === "message" && entry.message?.role === "assistant") {
          lastAssistantIdx = i;
          break;
        }
      }
      for (let i = lastAssistantIdx + 1; i < branch.length; i += 1) {
        const entry = branch[i] as { type?: string; customType?: string; id?: string };
        if (
          entry.type === "custom_message" &&
          (entry.customType === STATUS_CUSTOM_TYPE || entry.customType === REJECTION_CUSTOM_TYPE)
        ) {
          drafts.push({ type: "context_edit", targetId: entry.id, replacement: null });
        }
      }
    }

    if (continueRun) return { entries: drafts, continue: true };
    if (drafts.length !== event.entries.length) return { entries: drafts };
    return undefined;
  });

  // ---------- 机制二：context 工具 ----------

  pi.registerTool({
    name: CONTEXT_TOOL,
    label: "Context",
    description:
      "Manage your own conversation context. The context is an append-only edit log: you cannot rewrite " +
      "history, but you can omit or replace earlier messages so they leave (or shrink in) the model context " +
      "from the next request. Actions: 'list' shows visible entries (id, turn, role, size, preview); " +
      "'drop' omits entries by id; 'replace' swaps one entry's content for new text. Dropping an assistant " +
      "message automatically drops its tool results, and dropping a tool result automatically drops its " +
      "assistant message (unpaired tool results break the next API request). The first user message can " +
      "only be replaced, never dropped. Edits are queued and applied at turn end.",
    promptSnippet:
      "context: list/drop/replace earlier conversation entries to keep your context small (applies at turn end)",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("drop"), Type.Literal("replace")], {
        description: "What to do: list visible entries, drop entries by id, or replace one entry's content",
      }),
      ids: Type.Optional(
        Type.Array(Type.String({ description: "Entry id from list output" }), {
          description: "Target entry ids. drop: one or more. replace: exactly one.",
        }),
      ),
      replacement: Type.Optional(
        Type.String({ description: "New content for the entry (replace action only). Keep exact paths, names and errors." }),
      ),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const action = (params as { action?: string }).action;
      const ids = ((params as { ids?: unknown }).ids as string[] | undefined) ?? [];
      const replacement = (params as { replacement?: string }).replacement;

      if (action === "list") {
        const entries = collectVisibleEntries(ctx);
        const shown = entries.slice(-LIST_LIMIT);
        const lines = shown.map((entry) => {
          const tag = entry.edited ? "(edited) " : "";
          const turnTag = `t${entry.turn}`;
          const kind = entry.kind === "custom" ? "custom" : entry.kind;
          return `${turnTag.padEnd(5)} ${entry.id}  ${kind.padEnd(10)} ${fmtChars(entry.text.length).padStart(5)}  ${tag}${preview(entry.text)}`;
        });
        const header =
          entries.length > shown.length
            ? `${shown.length} of ${entries.length} visible entries (newest shown; older ones are compacted or omitted):`
            : `${entries.length} visible entries:`;
        return {
          content: [{ type: "text", text: [header, ...lines].join("\n") }],
          details: { action: "list", count: entries.length },
        };
      }

      if (action === "drop") {
        if (ids.length === 0) {
          return { content: [{ type: "text", text: "drop needs at least one id (see list)." }], details: { error: "no ids" } };
        }
        const entries = collectVisibleEntries(ctx);
        const byId = new Map(entries.map((e) => [e.id, e]));
        const missing = ids.filter((id) => !byId.has(id));
        if (missing.length > 0) {
          return {
            content: [{ type: "text", text: `Unknown or already-omitted ids: ${missing.join(", ")}. Run list for current ids.` }],
            details: { error: "unknown ids", missing },
          };
        }
        // 第一条 user 消息只能 replace 不能 drop（会话必须以 user 开头）。
        const firstUser = entries.find((e) => e.kind === "user");
        if (firstUser && ids.includes(firstUser.id)) {
          return {
            content: [
              {
                type: "text",
                text: `Cannot drop ${firstUser.id}: the conversation must start with a user message. Use replace on it to shorten the text instead.`,
              },
            ],
            details: { error: "first user message" },
          };
        }
        const closure = pairClosure(entries, ids);
        if (closure == null) {
          return {
            content: [{ type: "text", text: "Refusing: this drop set would leave unpaired tool results, which breaks the next API request." }],
            details: { error: "pairing" },
          };
        }
        const autoIncluded = [...closure].filter((id) => !ids.includes(id));
        for (const id of closure) {
          queueEdit(pendingEdits, { targetId: id, replacement: null, note: `drop ${id}` });
        }
        const text =
          `Queued ${closure.size} drop(s): ${[...closure].join(", ")}.` +
          (autoIncluded.length > 0 ? ` Auto-included for pairing: ${autoIncluded.join(", ")}.` : "") +
          " Applied at turn end; the next model request sees the smaller context.";
        return { content: [{ type: "text", text }], details: { action: "drop", dropped: [...closure] } };
      }

      if (action === "replace") {
        if (ids.length !== 1) {
          return { content: [{ type: "text", text: "replace needs exactly one id." }], details: { error: "ids" } };
        }
        if (typeof replacement !== "string" || replacement.trim() === "") {
          return { content: [{ type: "text", text: "replace needs non-empty replacement text." }], details: { error: "replacement" } };
        }
        const entries = collectVisibleEntries(ctx);
        const target = entries.find((e) => e.id === ids[0]);
        if (!target) {
          return {
            content: [{ type: "text", text: `Unknown or already-omitted id: ${ids[0]}. Run list for current ids.` }],
            details: { error: "unknown id" },
          };
        }
        if (target.kind === "toolResult" || target.kind === "assistant") {
          // 结构保持：替换只改内容，配对关系不受影响。
        }
        queueEdit(pendingEdits, { targetId: target.id, replacement: { content: replacement }, note: `replace ${target.id}` });
        return {
          content: [
            {
              type: "text",
              text: `Queued replace of ${target.id} (${target.kind}, was ${fmtChars(target.text.length)} chars -> ${fmtChars(replacement.length)} chars). Applied at turn end.`,
            },
          ],
          details: { action: "replace", targetId: target.id },
        };
      }

      return { content: [{ type: "text", text: `Unknown action: ${String(action)}` }], details: { error: "action" } };
    },
  });
}

function queueEdit(queue: PendingEdit[], edit: PendingEdit) {
  const existing = queue.findIndex((e) => e.targetId === edit.targetId);
  if (existing >= 0) queue.splice(existing, 1); // 同目标最后一条生效
  queue.push(edit);
}