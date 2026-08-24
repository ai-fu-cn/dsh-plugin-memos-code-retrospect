// dsh-plugin-memos-code-retrospect 集成测试（发布版，参数化）
// 真实插件代码 + 真实 MemOS 底座（独立临时 home）+ 真实 LLM 蒸馏（默认 ollama）
// 验证闭环：turn/end 蒸馏写入(type:rejected_solution) -> 下一轮编码任务 pre-step 加权召回注入
//
// 运行：node test/integration.mjs
// 环境变量（均可选）：
//   MEMOS_IT_HOME  独立测试记忆库目录，默认 <仓库根>/.it-data
//   OLLAMA_BASE    ollama 地址，默认 http://127.0.0.1:11434
//   DISTILL_MODEL  蒸馏模型，默认 qwen3:14b
import { apply } from "../dist/index.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const IT_HOME = process.env.MEMOS_IT_HOME || join(ROOT, "..", ".it-data");
const OLLAMA_BASE = process.env.OLLAMA_BASE || "http://127.0.0.1:11434";
const DISTILL_MODEL = process.env.DISTILL_MODEL || "qwen3:14b";
mkdirSync(IT_HOME, { recursive: true });

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`[it] ${ok ? "PASS" : "FAIL"} ${name}${detail ? " | " + detail : ""}`);
}

// ---------- mock ctx ----------
const handlers = new Map();
const logs = [];
function safeStr(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
function log(level, ...args) {
  const s = args.map((a) => (typeof a === "string" ? a : safeStr(a))).join(" ");
  logs.push(`[${level}] ${s}`);
  console.log(`[${level}] ${s}`);
}

const ctx = {
  logger: {
    info: (...a) => log("INFO", ...a),
    warn: (...a) => log("WARN", ...a),
    error: (...a) => log("ERROR", ...a),
  },
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {};
  },
  llm: {
    async prepareCall(params) {
      const messages = params.messages.map((m) => ({
        role: m.role,
        content: Array.isArray(m.content)
          ? m.content.map((c) => (typeof c === "string" ? c : c.text ?? "")).join("")
          : m.content,
      }));
      const model = params.model || DISTILL_MODEL;
      const resp = await fetch(`${OLLAMA_BASE}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          think: false,
          options: { num_predict: params.maxTokens ?? 2048, temperature: 0.1 },
        }),
      });
      if (!resp.ok || !resp.body) throw new Error(`ollama HTTP ${resp.status}`);
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function* stream() {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const t = line.trim();
            if (!t) continue;
            try {
              const j = JSON.parse(t);
              if (j.message?.content) yield { type: "text-delta", text: j.message.content };
              if (j.done) {
                yield { type: "finish", reason: j.done_reason ?? "stop" };
                return;
              }
            } catch {
              /* partial line */
            }
          }
        }
      }
      return { stream: stream() };
    },
  },
};

async function waitFor(pred, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

// ---------- 插件实例 ----------
const config = {
  enabled: true,
  home: IT_HOME,
  profileId: "integration-test",
  recallEnabled: true,
  captureEnabled: true,
  boostFactor: 2,
  recallTopK: 6,
  contextMaxChars: 3000,
  maxDistillContextChars: 8192,
  distillMaxTokens: 2048,
  distillTimeoutMs: 120000,
  distillMinChars: 60,
  distillRetries: 1,
  dedupeEnabled: true,
  dedupeThreshold: 0.82,
  valueFilterEnabled: true,
  distillModel: DISTILL_MODEL,
  codingKeywords: [
    "代码", "编码", "写一个", "写个", "实现", "函数", "方法", "类",
    "接口", "bug", "调试", "报错", "错误", "异常", "堆栈", "脚本",
    "python", "javascript", "typescript", "node", "js", "ts",
    "sql", "sqlite", "数据库", "算法", "重构", "优化", "性能",
    "测试", "单测", "修复", "补丁", "依赖", "npm", "pip",
    "命令行", "shell", "配置", "配置文件", "yaml", "json",
    "插件", "开发", "编译", "构建", "部署", "git", "commit",
    "review", "前端", "后端", "页面", "组件", "dsh", "memos",
    "harness", "dist", "node_modules",
  ],
};

let dispose;
try {
  dispose = await apply(ctx, config);
  record("插件 apply 加载", true);
} catch (error) {
  record("插件 apply 加载", false, String(error));
  console.error(error);
  process.exit(1);
}

// ---------- 场景1：编码失败回合 -> turn/end 蒸馏写入 ----------
const session1 = {
  id: "it-session-001",
  header: { agentPreset: "default", cwd: IT_HOME },
  requestHeader: () => ({ config: { provider: "ollama", model: DISTILL_MODEL } }),
  events: [
    {
      type: "user/message",
      data: {
        turn: 1,
        source: { kind: "user" },
        content: [{ type: "text", text: "帮我写一个 Python 脚本，用 requests 爬取网页并解析标题，请求失败要自动重试。" }],
      },
    },
    {
      type: "assistant/message",
      data: {
        turn: 1,
        message: {
          content: [
            { type: "text", text: "计划：用 requests.get 拉取 HTML，BeautifulSoup 解析 title 标签，异常时 sleep 后重试 3 次。" },
          ],
        },
      },
    },
    {
      type: "tool/call",
      data: { turn: 1, name: "shell_executor", arguments: 'python -c "import requests; print(requests.get(\'http://example.com\'))"' },
    },
    {
      type: "tool/result",
      data: { turn: 1, content: [{ type: "text", text: "报错：requests.exceptions.ConnectionError: Max retries exceeded with url / (Caused by NewConnectionError 连接被拒绝)" }] },
    },
    {
      type: "assistant/message",
      data: {
        turn: 1,
        message: {
          content: [
            { type: "text", text: "requests 直连被拒，否决这个方案。改用 httpx 并配置代理，同时先检查网络连通性；重试策略改为指数退避。" },
          ],
        },
      },
    },
  ],
};

for (const h of handlers.get("session/event") ?? []) {
  h(session1, { type: "turn/end", data: { turn: 1 } });
}

const distilledOk = await waitFor(
  () => logs.some((l) => l.includes("distilled trace=")),
  120000,
);
record("turn/end 蒸馏写入（distilled trace 日志）", distilledOk);
if (distilledOk) {
  const line = logs.find((l) => l.includes("distilled trace="));
  console.log("    ", line);
}

// ---------- 场景2：下一轮编码任务 -> pre-step 加权召回注入 ----------
const session2 = {
  id: "it-session-002",
  header: { agentPreset: "default", cwd: IT_HOME },
  requestHeader: () => ({ config: { provider: "ollama", model: DISTILL_MODEL } }),
  events: [],
};
const decision = {
  kind: "enter",
  messages: [
    { role: "user", content: [{ type: "text", text: "继续上一个 Python 爬虫脚本，处理网页请求失败的问题，这次改用新方案" }] },
  ],
};
const payload = { step: 1, turn: 2, agent: { session: session2 }, signal: AbortSignal.timeout(60000) };

let injected = null;
for (const h of handlers.get("agent/pre-step") ?? []) {
  const r = await h(payload, async () => decision);
  if (r && Array.isArray(r.messages) && r.messages.some((m) => JSON.stringify(m).includes("retrospect_context"))) {
    injected = r;
  }
}
record("pre-step 注入 <retrospect_context>", Boolean(injected));
if (injected) {
  const lastMsg = injected.messages[injected.messages.length - 1];
  console.log("--- injected message preview ---");
  console.log(safeStr(lastMsg).slice(0, 1800));
}

// ---------- 清理 ----------
try {
  if (dispose) await dispose();
  record("插件 dispose（core.shutdown）", true);
} catch (error) {
  record("插件 dispose（core.shutdown）", false, String(error));
}

console.log("\n==== 集成测试汇总 ====");
const pass = results.filter((r) => r.ok).length;
const fail = results.filter((r) => !r.ok).length;
for (const r of results) console.log(`  ${r.ok ? "ok" : "FAIL"}  ${r.name}`);
console.log(`  -> ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
