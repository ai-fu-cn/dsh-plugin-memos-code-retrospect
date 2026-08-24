// @ts-check
/**
 * dsh-plugin-memos-code-retrospect
 *
 * 借鉴 mneme 的编码对话复盘蒸馏业务逻辑，不引入 mneme 二进制、不创建独立数据库；
 * 所有记忆存储、向量检索、归档淘汰、生命周期全部复用 MemOS 记忆底座。
 *
 * 写入链路（turn/end）：
 *   DSH 一轮完整交互结束后，获取本轮完整会话上下文（用户输入 → 助手思考/回答 →
 *   工具调用与结果），对超长上下文截断；调用 LLM 蒸馏，输出固定格式 JSON：
 *     { rejected_solution: [], pitfall: [], constraint: [] }
 *   过滤低价值条目、去重后，打上标签 type:rejected_solution 写入 MemOS。
 *   本轮蒸馏产物本轮不可用，下一轮才会被召回。
 *
 * 读取链路（agent/pre-step）：
 *   Agent 每轮 LLM 推理前，判断是否为编码类任务：
 *     编码任务 → 检索 MemOS，提升 type:rejected_solution 标签权重后注入提示词；
 *     非编码任务 → 忽略该标签记忆，防止噪声污染。
 *
 * 能力复用：刻意不实现 mneme 的 hot/warm/cold 冷热分层、HNSW 向量索引；
 * 向量检索、记忆合并、归档、淘汰、软删除全部交给 MemOS。
 *
 * 版本：v2 健壮版（在 v1 最小科研版之上追加 JSON 降级重试、记忆去重、
 * 价值过滤、日志埋点；可选扩展 TencentDB 同步见 README，默认关闭）。
 */
import {
  createUserMessage,
  ReasoningEffortId,
} from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  resolveHome,
} from "@memtensor/memos-local-plugin/dist/core/config/index.js";
import { bootstrapMemoryCore } from "@memtensor/memos-local-plugin/dist/core/index.js";

export const name = "dsh-plugin-memos-code-retrospect";
export const inject = ["llm"];

const AGENT = "deepseek-harness";
const PLUGIN_ID = "dsh-plugin-memos-code-retrospect";
const REJECTED_TAG = "type:rejected_solution";
const EXTRA_TAGS = ["type:rejected_solution", "memos-code-retrospect"];
const CONTEXT_TAG = "retrospect_context";

const DEFAULT_CODING_KEYWORDS = [
  "代码", "编码", "写一个", "写个", "实现", "函数", "方法", "类",
  "接口", "bug", "调试", "报错", "错误", "异常", "堆栈", "脚本",
  "python", "javascript", "typescript", "node", "js", "ts",
  "sql", "sqlite", "数据库", "算法", "重构", "优化", "性能",
  "测试", "单测", "修复", "补丁", "依赖", "npm", "pip",
  "命令行", "shell", "配置", "配置文件", "yaml", "json",
  "插件", "开发", "编译", "构建", "部署", "git", "commit",
  "review", "前端", "后端", "页面", "组件", "dsh", "memos",
  "harness", "dist", "node_modules",
];

const DISTILL_SYSTEM = [
  "你是「代码回顾蒸馏器」。基于用户提供的一轮完整对话（用户请求 + 助手思考/回答 + 工具调用与结果），",
  "提取以下三类实体，只输出一个合法 JSON 对象，不要输出任何其他内容（不要 Markdown 代码块、不要解释）。",
  "",
  "字段定义（均允许为空数组）：",
  "1. rejected_solution: 被否决/废弃的实现方案数组，每项 { title, context, reason, verdict }：",
  "   title=方案简述；context=提出背景；reason=被否决/放弃的原因；verdict=最终结论。",
  "2. pitfall: 调试踩坑记录数组，每项 { title, symptom, root_cause, solution, avoidance }：",
  "   title=问题简述；symptom=现象/报错；root_cause=根因；solution=解决方案；avoidance=如何避免。",
  "3. constraint: 项目工程约束数组，每项 { constraint, source, impact }：",
  "   constraint=约束描述；source=来源（如「用户明确要求」/「从报错推断」）；impact=影响。",
  "",
  "要求：",
  "- 忠实于对话内容，严禁编造；信息不足的字段用 null。",
  "- 只保留真正有意义的否决方案、踩坑、工程约束；普通闲聊、临时无关对话一律不提取（输出空数组）。",
  "- 每条记录尽量自包含（后续会被向量化后单独检索），title/constraint 能独立概括该条。",
].join("\n");

/** 埋点统计（科研版极简，仅日志输出） */
const stats = {
  distilled: 0,
  written: 0,
  deduped: 0,
  failed: 0,
  retried: 0,
  totalMs: 0,
};

const Config = Schema.intersect([
  Schema.object({
    enabled: Schema.boolean().default(true),
    home: Schema.string().default(""),
    profileId: Schema.string().default("default"),
    // 读取链路
    recallEnabled: Schema.boolean().default(true),
    recallTimeoutMs: Schema.number().default(3000),
    recallTopK: Schema.number().default(6),
    boostFactor: Schema.number().default(2),
    contextMaxChars: Schema.number().default(3000),
    codingKeywords: Schema.array(Schema.string()).default(DEFAULT_CODING_KEYWORDS),
    // 写入链路
    captureEnabled: Schema.boolean().default(true),
    distillModel: Schema.string().default(""),
    distillMaxTokens: Schema.number().default(2048),
    distillTimeoutMs: Schema.number().default(60000),
    distillMinChars: Schema.number().default(300),
    maxDistillContextChars: Schema.number().default(8192),
    distillRetries: Schema.number().default(1),
    dedupeEnabled: Schema.boolean().default(true),
    dedupeThreshold: Schema.number().default(0.82),
    valueFilterEnabled: Schema.boolean().default(true),
  }),
]);

export { Config };

export async function apply(ctx, config) {
  if (!config.enabled) return;

  const home = resolveHome(AGENT, config.home || join(homedir(), ".dsh", "memos-plugin", "data"));
  const loaded = await loadConfig(home, AGENT);
  const core = await bootstrapMemoryCore({
    agent: AGENT,
    namespace: {
      agentKind: AGENT,
      profileId: config.profileId,
      profileLabel: config.profileId,
    },
    home,
    config: loaded.config,
    autoRecovery: false,
    initLogging: false,
  });
  await core.init();

  /** 蒸馏写库按 session 串行，避免与主插件/自身并发写 SQLite。 */
  const queueBySession = new Map();
  const latestRouteBySession = new Map();
  let latestSession = null;

  function namespaceFor(session) {
    const preset = session.header?.["agentPreset"];
    const profileId =
      typeof preset === "string" && preset.trim()
        ? preset.trim()
        : config.profileId;
    return {
      agentKind: AGENT,
      profileId,
      profileLabel: profileId,
      workspacePath: session.header?.cwd,
      sessionKey: session.id,
    };
  }

  function enqueue(sessionId, task) {
    const previous = queueBySession.get(sessionId) ?? Promise.resolve();
    const settled = previous
      .then(task)
      .catch((error) =>
        ctx.logger.warn(`[retrospect] background distill failed: ${String(error)}`),
      )
      .finally(() => {
        if (queueBySession.get(sessionId) === settled) {
          queueBySession.delete(sessionId);
        }
      });
    queueBySession.set(sessionId, settled);
  }

  const unsubscribers = [];

  // ---- 1) turn/end：对本轮完整对话做 LLM 蒸馏，写入 MemOS（type:rejected_solution） ----
  unsubscribers.push(
    ctx.on("session/event", (session, event) => {
      latestSession = session;
      if (event.type !== "turn/end") return;
      const data = asRecord(event.data);
      const turn = readNumber(data, "turn");
      if (turn === undefined || !config.captureEnabled) return;

      // 记录本会话最新 LLM 路由（provider/model），供蒸馏使用。
      const route = extractRoute(session);
      if (route) latestRouteBySession.set(session.id, route);

      enqueue(session.id, () =>
        distillTurn(ctx, core, session, turn, config, latestRouteBySession),
      );
    }),
  );

  // ---- 2) agent/pre-step：编码任务时检索 rejected_solution 加权记忆并注入 ----
  unsubscribers.push(
    ctx.on("agent/pre-step", async (payload, next) => {
      const decision = await next();
      if (!config.recallEnabled || !decision || payload.step !== 1) return decision;
      const userText = userTextFromMessages(decision.messages);
      if (!userText || !isCodingTask(userText, config.codingKeywords)) return decision;
      const session = payload.agent?.session ?? latestSession;
      if (!session) return decision;
      try {
        const context = await recallRejectedBoosted(
          core,
          namespaceFor(session),
          session,
          userText,
          config,
          payload.signal,
        );
        if (!context) return decision;
        ctx.logger.info(
          `[retrospect] injected rejected_solution recall session=${session.id} turn=${payload.turn}`,
        );
        return {
          kind: "enter",
          messages: [...decision.messages, createRecallMessage(context)],
        };
      } catch (error) {
        ctx.logger.warn(`[retrospect] recall failed: ${String(error)}`);
        return decision;
      }
    }),
  );

  return async () => {
    for (const unsub of unsubscribers.splice(0).reverse()) {
      try {
        unsub();
      } catch {
        /* noop */
      }
    }
    try {
      await core.shutdown();
    } catch (error) {
      ctx.logger.warn(`[retrospect] core shutdown failed: ${String(error)}`);
    }
  };
}

// ================= 写入链路：回合结束蒸馏 =================

async function distillTurn(ctx, core, session, turn, config, latestRouteBySession) {
  const startedAt = Date.now();
  const rawTranscript = buildTurnTranscript(session, turn);
  if (!rawTranscript || rawTranscript.length < config.distillMinChars) return;
  // 边界保护：超长上下文自动截断，防止蒸馏 prompt 溢出。
  const transcript = truncate(rawTranscript, config.maxDistillContextChars);
  const route = latestRouteBySession.get(session.id);
  if (!route) {
    ctx.logger.warn(`[retrospect] no LLM route for session ${session.id}; skip distill`);
    return;
  }
  const distilled = await distillWithLlm(ctx, route, transcript, config);
  if (!distilled) return; // 解析失败已计 failed，不写入
  const filtered = config.valueFilterEnabled
    ? filterLowValue(distilled)
    : distilled;
  if (isEmptyDistilled(filtered)) {
    ctx.logger.info(`[retrospect] distill produced no valuable entities; skip write session=${session.id} turn=${turn}`);
    return;
  }
  // 记忆去重：写入前检索比对相似度，过滤高度重复记忆。
  if (config.dedupeEnabled) {
    const dupTitle = firstMeaningfulTitle(filtered);
    if (dupTitle) {
      const isDup = await isDuplicate(core, namespaceForSession(session), session, dupTitle, config);
      if (isDup) {
        stats.deduped += 1;
        ctx.logger.info(`[retrospect] deduped near-duplicate memory session=${session.id} turn=${turn} title=${dupTitle.slice(0, 60)}`);
        return;
      }
    }
  }
  const traceId = await writeRetrospect(core, session, turn, transcript, filtered);
  stats.distilled += 1;
  stats.written += 1;
  stats.totalMs += Date.now() - startedAt;
  ctx.logger.info(
    `[retrospect] distilled trace=${traceId} session=${session.id} turn=${turn} ` +
      `rejected=${filtered.rejected_solution?.length ?? 0} pitfall=${filtered.pitfall?.length ?? 0} constraint=${filtered.constraint?.length ?? 0} ` +
      `ms=${Date.now() - startedAt} | stats=${JSON.stringify(stats)}`,
  );
}

/**
 * 调用 DSH 自己的 LlmRuntime 做蒸馏。不走 MemOS hostLlmBridge，
 * 因此不依赖 turn 内的 AsyncLocalStorage route 上下文。
 * v2：解析失败不崩溃，输出告警日志，支持最多 distillRetries 次重试。
 */
async function distillWithLlm(ctx, route, transcript, config) {
  const attempts = Math.max(0, config.distillRetries) + 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const text = await callDistillOnce(ctx, route, transcript, config);
      const parsed = parseDistilledJson(text);
      if (parsed) return parsed;
      lastError = new Error("distill JSON parse failed");
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) {
      stats.retried += 1;
      ctx.logger.warn(`[retrospect] distill attempt ${attempt}/${attempts} failed (${String(lastError)}); retrying`);
    }
  }
  stats.failed += 1;
  ctx.logger.warn(`[retrospect] distill failed after ${attempts} attempt(s): ${String(lastError)}`);
  return null;
}

async function callDistillOnce(ctx, route, transcript, config) {
  const messages = [
    {
      role: "system",
      content: [{ type: "text", text: DISTILL_SYSTEM }],
    },
    {
      role: "user",
      content: [{ type: "text", text: transcript }],
      source: { kind: "plugin", plugin: PLUGIN_ID },
    },
  ];
  const signal = AbortSignal.timeout(config.distillTimeoutMs);
  const prepared = await ctx.llm.prepareCall(
    {
      provider: route.provider,
      model: config.distillModel || route.model,
      reasoningEffort: route.reasoningEffort ?? ReasoningEffortId("off"),
      maxTokens: config.distillMaxTokens,
      messages,
    },
    signal,
  );
  const { text, finishReason } = await collectText(prepared.stream);
  if (finishReason !== "stop") {
    throw new Error(`distill LLM finish=${finishReason}`);
  }
  return text;
}

/** 自实现 stream 文本组装（不依赖 BlockAssembler 内部实现）。 */
async function collectText(stream) {
  const parts = [];
  let finishReason = null;
  for await (const chunk of stream) {
    if (chunk && chunk.type === "text-delta" && typeof chunk.text === "string") {
      parts.push(chunk.text);
    } else if (chunk && chunk.type === "finish") {
      finishReason = chunk.reason ?? null;
      break;
    }
  }
  return { text: parts.join(""), finishReason };
}

/** 写入 MemOS：prepareTurn -> onTurnEnd -> 合并 type:rejected_solution 标签。 */
async function writeRetrospect(core, session, turn, transcript, distilled) {
  const ns = namespaceForSession(session);
  const userText = firstUserLine(transcript) || truncate(transcript, 2000);
  const prepared = await core.prepareTurn({
    agent: AGENT,
    namespace: ns,
    sessionId: session.id,
    turnKey: `${session.id}:${turn}:retrospect`,
    userText: truncate(userText, 4000),
    contextHints: {
      __memosBackgroundLifecycle: true,
      retrospect: true,
      dshTurn: turn,
      cwd: session.header?.cwd,
    },
    ts: Date.now(),
  });
  const result = await core.onTurnEnd({
    agent: AGENT,
    namespace: ns,
    sessionId: prepared.sessionId,
    episodeId: prepared.episodeId,
    agentText: JSON.stringify(distilled, null, 2),
    toolCalls: [],
    contextHints: {
      retrospect: true,
      dshSession: session.id,
      dshTurn: turn,
      cwd: session.header?.cwd,
    },
    ts: Date.now(),
  });
  const trace = await core.getTrace(result.traceId);
  const mergedTags = unique([...(trace?.tags ?? []), ...EXTRA_TAGS]);
  await core.updateTrace(result.traceId, { tags: mergedTags });
  return result.traceId;
}

/** 写入前去重：检索比对相似度，过滤高度重复记忆。失败不阻断写入（fail-open）。 */
async function isDuplicate(core, namespace, session, title, config) {
  try {
    const result = await core.searchMemory(
      {
        agent: AGENT,
        namespace,
        sessionId: session.id,
        query: title,
        reason: "tool_driven",
        contextHints: { retrospectDedupe: true },
        deadlineAt: Date.now() + config.recallTimeoutMs,
      },
      { signal: AbortSignal.timeout(config.recallTimeoutMs) },
    );
    for (const hit of result.hits ?? []) {
      const snippet = hit.snippet ?? "";
      const sim = similarity(title, snippet);
      if (sim >= config.dedupeThreshold) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ================= 读取链路：推理前加权召回 =================

async function recallRejectedBoosted(core, namespace, session, userText, config, signal) {
  const deadlineAt = Date.now() + config.recallTimeoutMs;
  const result = await core.searchMemory(
    {
      agent: AGENT,
      namespace,
      sessionId: session.id,
      query: userText,
      reason: "turn_start",
      contextHints: { retrospectRecall: true, boostTag: REJECTED_TAG },
      deadlineAt,
    },
    { signal },
  );
  const scored = [];
  for (const hit of result.hits ?? []) {
    let score = hit.score;
    let boosted = false;
    if (hit.refKind === "trace") {
      try {
        const trace = await core.getTrace(hit.refId);
        boosted = Boolean(trace?.tags?.includes(REJECTED_TAG));
      } catch {
        /* 单条失败不阻断整体 */
      }
    }
    if (boosted) score = score * config.boostFactor;
    scored.push({ hit, score, boosted });
  }
  scored.sort((a, b) => b.score - a.score);
  const body = scored
    .slice(0, config.recallTopK)
    .map(({ hit, score, boosted }) => {
      const tag = boosted ? ` [${REJECTED_TAG}]` : "";
      return `- (score ${score.toFixed(3)}${tag}) ${hit.snippet ?? ""}`;
    })
    .join("\n");
  return wrapContext(body, config.contextMaxChars, CONTEXT_TAG);
}

// ================= 蒸馏产物处理 =================

function parseDistilledJson(text) {
  if (!text) return null;
  let candidate = text.trim();
  const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      rejected_solution: Array.isArray(parsed.rejected_solution) ? parsed.rejected_solution : [],
      pitfall: Array.isArray(parsed.pitfall) ? parsed.pitfall : [],
      constraint: Array.isArray(parsed.constraint) ? parsed.constraint : [],
    };
  } catch {
    return null;
  }
}

/** v2 价值过滤：过滤低价值噪声，仅保留有实质内容的条目。 */
function filterLowValue(distilled) {
  return {
    rejected_solution: (distilled.rejected_solution ?? []).filter(hasSubstance),
    pitfall: (distilled.pitfall ?? []).filter(hasSubstance),
    constraint: (distilled.constraint ?? []).filter(hasSubstance),
  };
}

function hasSubstance(entity) {
  if (!entity || typeof entity !== "object") return false;
  const title = String(entity.title ?? entity.constraint ?? "").trim();
  return title.length >= 6;
}

function isEmptyDistilled(filtered) {
  return (
    (filtered.rejected_solution?.length ?? 0) === 0 &&
    (filtered.pitfall?.length ?? 0) === 0 &&
    (filtered.constraint?.length ?? 0) === 0
  );
}

function firstMeaningfulTitle(filtered) {
  const first = filtered.rejected_solution?.[0]?.title
    ?? filtered.pitfall?.[0]?.title
    ?? filtered.constraint?.[0]?.constraint;
  return typeof first === "string" && first.trim() ? first.trim() : "";
}

/** 字符二元组 Jaccard 相似度（轻量，科研版够用）。 */
function similarity(a, b) {
  const normA = normalizeKey(a);
  const normB = normalizeKey(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const grams = (s) => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    if (s.length === 1) out.add(s);
    return out;
  };
  const ga = grams(normA);
  const gb = grams(normB);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  const union = ga.size + gb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function normalizeKey(text) {
  return String(text).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

// ================= 工具函数 =================

function extractRoute(session) {
  try {
    const persisted = session.requestHeader?.();
    const config = persisted?.config;
    const provider = nonEmptyString(config?.provider);
    const model = nonEmptyString(config?.model);
    if (!provider || !model) return undefined;
    const reasoningEffort = nonEmptyString(config?.reasoningEffort);
    return {
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  } catch {
    return undefined;
  }
}

function buildTurnTranscript(session, turn) {
  const lines = [];
  for (const ev of session.events ?? []) {
    const data = asRecord(ev.data);
    if (readNumber(data, "turn") !== turn) continue;
    switch (ev.type) {
      case "user/message": {
        const source = asRecord(data.source);
        if (source.kind !== "user") break;
        const text = textFromContent(data.content, "text");
        if (text) lines.push(`用户：${text}`);
        break;
      }
      case "assistant/message": {
        const msg = asRecord(data.message);
        if (!Array.isArray(msg.content)) break;
        const text = textFromContent(msg.content, "text");
        if (text) lines.push(`助手：${text}`);
        const thinking = textFromContent(msg.content, "reasoning");
        if (thinking) lines.push(`助手思考：${thinking}`);
        break;
      }
      case "tool/call": {
        const args =
          typeof data.arguments === "string"
            ? data.arguments
            : safeStringify(data.arguments) || "";
        lines.push(`工具调用：${data.name}(${truncate(args, 500)})`);
        break;
      }
      case "tool/result": {
        const out = summarizeToolResult(data);
        if (out) lines.push(`工具结果：${out}`);
        break;
      }
      case "tool/code-dispatch": {
        const out = summarizeCodeDispatch(data);
        if (out) lines.push(`代码执行：${out}`);
        break;
      }
      default:
        break;
    }
  }
  return lines.join("\n");
}

function summarizeToolResult(data) {
  const ok = data.ok === true || data.ok === undefined;
  const status = ok ? "成功" : "失败";
  const out = typeof data.output === "string" ? data.output : safeStringify(data.output);
  if (!out) return status;
  return `${status} ${truncate(out, 800)}`;
}

function summarizeCodeDispatch(data) {
  const ok = data.ok === true || data.ok === undefined;
  const status = ok ? "成功" : "失败";
  const out = typeof data.output === "string" ? data.output : safeStringify(data.output);
  if (!out) return status;
  return `${status} ${truncate(out, 800)}`;
}

function isCodingTask(userText, keywords) {
  const text = String(userText).toLowerCase();
  return keywords.some((kw) => text.includes(kw.toLowerCase()));
}

/** 从 pre-step 的 messages 中提取最近一条真实用户文本（跳过插件注入/工具消息）。 */
function userTextFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (!msg || msg.role !== "user") continue;
    const source = asRecord(msg.source);
    if (source.kind === "plugin" || source.kind === "tool") continue;
    const text = textFromContent(msg.content, "text");
    if (text) return text;
  }
  return "";
}

function textFromContent(content, kind) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === kind && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function firstUserLine(transcript) {
  for (const line of transcript.split("\n")) {
    if (line.startsWith("用户：")) {
      const text = line.slice("用户：".length).trim();
      if (text) return text;
    }
  }
  return "";
}

function namespaceForSession(session) {
  const profileId = session.header?.["agentPreset"] || "default";
  return {
    agentKind: AGENT,
    profileId,
    profileLabel: profileId,
    workspacePath: session.header?.cwd,
    sessionKey: session.id,
  };
}

function createRecallMessage(text) {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: {
      kind: "plugin",
      plugin: PLUGIN_ID,
      form: "recall",
    },
  });
}

function wrapContext(body, maxChars, tagName, suffix = "\n\n[Memory context truncated.]") {
  const trimmed = (body ?? "").trim();
  if (!trimmed) return "";
  const open = `<${tagName}>\n`;
  const close = `\n</${tagName}>`;
  const available = Math.max(0, maxChars - open.length - close.length);
  const clipped =
    trimmed.length <= available
      ? trimmed
      : `${trimmed.slice(0, Math.max(0, available - suffix.length)).trimEnd()}${suffix}`;
  return `${open}${clipped}${close}`;
}

function asRecord(value) {
  return value && typeof value === "object" ? value : {};
}

function readNumber(obj, key) {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function truncate(text, max) {
  const s = typeof text === "string" ? text : String(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function unique(list) {
  return [...new Set(list)];
}

// ================= 测试钩子（仅单元测试使用） =================
export const __test = {
  distillTurn,
  distillWithLlm,
  writeRetrospect,
  recallRejectedBoosted,
  isDuplicate,
  parseDistilledJson,
  filterLowValue,
  isEmptyDistilled,
  hasSubstance,
  firstMeaningfulTitle,
  similarity,
  isCodingTask,
  userTextFromMessages,
  buildTurnTranscript,
  wrapContext,
  extractRoute,
};
