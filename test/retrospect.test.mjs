// dsh-plugin-memos-code-retrospect 单元测试（v2）
// 运行：node test/retrospect.test.mjs
// 覆盖：蒸馏 JSON 解析、价值过滤、去重、编码任务判定、加权召回、完整链路模拟。
import assert from "node:assert/strict";
import { __test as t } from "../dist/index.js";

let passed = 0;
let failed = 0;
const pendingAsync = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(`      ${String(error?.stack ?? error)}`);
  }
}
function checkAsync(name, fn) {
  const p = Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ok  ${name}`);
    })
    .catch((error) => {
      failed += 1;
      console.error(`FAIL  ${name}`);
      console.error(`      ${String(error?.stack ?? error)}`);
    });
  pendingAsync.push(p);
  return p;
}

// ---------- 1. 蒸馏 JSON 解析 ----------
check("parseDistilledJson: 纯 JSON", () => {
  const out = t.parseDistilledJson(
    '{"rejected_solution":[{"title":"方案A","reason":"太慢"}],"pitfall":[],"constraint":[]}',
  );
  assert.equal(out.rejected_solution.length, 1);
  assert.equal(out.pitfall.length, 0);
  assert.equal(out.constraint.length, 0);
});

check("parseDistilledJson: 带 ```json 围栏", () => {
  const out = t.parseDistilledJson('```json\n{"rejected_solution":[],"pitfall":[{"title":"x"}],"constraint":[]}\n```');
  assert.equal(out.pitfall.length, 1);
});

check("parseDistilledJson: 非法输入返回 null", () => {
  assert.equal(t.parseDistilledJson("not json at all"), null);
  assert.equal(t.parseDistilledJson(""), null);
  assert.equal(t.parseDistilledJson(null), null);
});

check("parseDistilledJson: 字段缺失补空数组", () => {
  const out = t.parseDistilledJson('{"rejected_solution":[]}');
  assert.deepEqual(out.pitfall, []);
  assert.deepEqual(out.constraint, []);
});

// ---------- 2. 价值过滤 ----------
check("filterLowValue: 过滤过短标题", () => {
  const filtered = t.filterLowValue({
    rejected_solution: [{ title: "方案A", reason: "x" }, { title: "这个方案因为性能太差被否决改用缓存方案", reason: "性能" }],
    pitfall: [{ title: "踩坑" }, { title: "本地部署时遇到 embedding fetch failed 的完整根因与解决", symptom: "报错" }],
    constraint: [{ constraint: "不要" }, { constraint: "项目必须复用 MemOS 向量检索能力不得新建数据库", source: "用户明确要求" }],
  });
  assert.equal(filtered.rejected_solution.length, 1);
  assert.equal(filtered.pitfall.length, 1);
  assert.equal(filtered.constraint.length, 1);
});

check("isEmptyDistilled: 全空判定", () => {
  assert.equal(t.isEmptyDistilled({ rejected_solution: [], pitfall: [], constraint: [] }), true);
  assert.equal(
    t.isEmptyDistilled({ rejected_solution: [{ title: "x" }], pitfall: [], constraint: [] }),
    false,
  );
});

// ---------- 3. 编码任务判定 ----------
const KEYWORDS = ["代码", "编码", "写一个", "插件", "python", "sql", "部署", "修复", "测试"];
check("isCodingTask: 命中", () => {
  assert.equal(t.isCodingTask("帮我写一个 python 脚本", KEYWORDS), true);
  assert.equal(t.isCodingTask("这个插件报错了怎么修复", KEYWORDS), true);
});
check("isCodingTask: 未命中", () => {
  assert.equal(t.isCodingTask("帮我看看这张照片怎么样", KEYWORDS), false);
  assert.equal(t.isCodingTask("今天天气不错", KEYWORDS), false);
});

// ---------- 4. 去重相似度 ----------
check("similarity: 相同/近似/无关", () => {
  assert.equal(t.similarity("embedding fetch failed 的修复", "embedding fetch failed 的修复"), 1);
  assert.ok(t.similarity("transformers.js 模型加载失败", "transformers.js 模型加载失败 解决") > 0.8);
  assert.ok(t.similarity("写个脚本处理文件", "今天午饭吃什么") < 0.3);
});

// ---------- 5. 完整链路模拟 ----------
function makeMockCore({ hitTags = {}, hits = [], dedupeHits = [] } = {}) {
  const written = [];
  return {
    written,
    searchMemory: async (query) => {
      if (query.contextHints?.retrospectDedupe) return { hits: dedupeHits };
      return { hits };
    },
    getTrace: async (id) => ({ tags: hitTags[id] ?? [] }),
    prepareTurn: async (input) => ({ sessionId: input.sessionId, episodeId: "ep-1" }),
    onTurnEnd: async (input) => {
      written.push(input);
      return { traceId: `trace-${written.length}` };
    },
    updateTrace: async () => null,
  };
}

function makeMockSession(turnEvents) {
  return {
    id: "sess-1",
    header: { cwd: "C:\\work", agentPreset: "default" },
    requestHeader: () => ({ config: { provider: "deepseek", model: "deepseek-chat" } }),
    events: turnEvents,
  };
}

function event(type, data) {
  return { type, data };
}

const codingTurnEvents = [
  event("turn/start", { turn: 1 }),
  event("user/message", { turn: 1, source: { kind: "user" }, content: [{ type: "text", text: "写一个 Python 脚本处理 CSV" }] }),
  event("assistant/message", {
    turn: 1,
    message: {
      content: [
        { type: "reasoning", text: "考虑用 pandas 方案" },
        { type: "text", text: "我用 pandas 来实现" },
      ],
    },
  }),
  event("tool/call", { turn: 1, name: "shell_executor", arguments: '{"command":"pip install pandas"}' }),
  event("tool/result", { turn: 1, ok: false, output: "ModuleNotFoundError: No module named 'pandas'" }),
  event("assistant/message", {
    turn: 1,
    message: { content: [{ type: "text", text: "改用标准库 csv 模块" }] },
  }),
  event("turn/end", { turn: 1 }),
];

checkAsync("链路：编码失败回合 → 蒸馏写入（含标签合并）", async () => {
  const core = makeMockCore();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: {
      prepareCall: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", index: 0, text: '{"rejected_solution":[{"title":"pandas 方案被否决改用 csv 模块","reason":"环境无 pandas 依赖安装失败","verdict":"采用标准库"}],"pitfall":[{"title":"pip 安装 pandas 失败根因是离线环境","symptom":"ModuleNotFoundError","root_cause":"离线环境无法拉包","solution":"使用标准库","avoidance":"先检查依赖可用性"}],"constraint":[]}' };
          yield { type: "finish", reason: "stop" };
        })(),
      }),
    },
  };
  const routes = new Map([["sess-1", { provider: "deepseek", model: "deepseek-chat" }]]);
  await t.distillTurn(ctx, core, makeMockSession(codingTurnEvents), 1, {
    captureEnabled: true,
    distillMinChars: 0,
    maxDistillContextChars: 8192,
    distillModel: "",
    distillMaxTokens: 2048,
    distillTimeoutMs: 60000,
    distillRetries: 1,
    valueFilterEnabled: true,
    dedupeEnabled: false,
  }, routes);
  assert.equal(core.written.length, 1);
  const body = JSON.parse(core.written[0].agentText);
  assert.equal(body.rejected_solution.length, 1);
  assert.equal(body.pitfall.length, 1);
});

checkAsync("链路：蒸馏 JSON 解析失败 → 重试一次后成功", async () => {
  let calls = 0;
  const core = makeMockCore();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: {
      prepareCall: async () => {
        calls += 1;
        return {
          stream: (async function* () {
            if (calls === 1) {
              yield { type: "text-delta", index: 0, text: "抱歉我无法输出 JSON" };
            } else {
              yield { type: "text-delta", index: 0, text: '{"rejected_solution":[],"pitfall":[{"title":"重试后成功写入的踩坑记录","symptom":"","root_cause":"","solution":"","avoidance":""}],"constraint":[]}' };
            }
            yield { type: "finish", reason: "stop" };
          })(),
        };
      },
    },
  };
  const routes = new Map([["sess-1", { provider: "deepseek", model: "deepseek-chat" }]]);
  await t.distillTurn(ctx, core, makeMockSession(codingTurnEvents), 1, {
    captureEnabled: true,
    distillMinChars: 0,
    maxDistillContextChars: 8192,
    distillModel: "",
    distillMaxTokens: 2048,
    distillTimeoutMs: 60000,
    distillRetries: 1,
    valueFilterEnabled: true,
    dedupeEnabled: false,
  }, routes);
  assert.equal(calls, 2);
  assert.equal(core.written.length, 1);
});

checkAsync("链路：去重命中 → 跳过写入", async () => {
  const core = makeMockCore({
    dedupeHits: [{ score: 0.95, snippet: "pandas 方案被否决改用 csv 模块" }],
  });
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: {
      prepareCall: async () => ({
        stream: (async function* () {
          yield { type: "text-delta", index: 0, text: '{"rejected_solution":[{"title":"pandas 方案被否决改用 csv 模块","reason":"x","verdict":"y"}],"pitfall":[],"constraint":[]}' };
          yield { type: "finish", reason: "stop" };
        })(),
      }),
    },
  };
  const routes = new Map([["sess-1", { provider: "deepseek", model: "deepseek-chat" }]]);
  await t.distillTurn(ctx, core, makeMockSession(codingTurnEvents), 1, {
    captureEnabled: true,
    distillMinChars: 0,
    maxDistillContextChars: 8192,
    distillModel: "",
    distillMaxTokens: 2048,
    distillTimeoutMs: 60000,
    distillRetries: 1,
    valueFilterEnabled: true,
    dedupeEnabled: true,
    dedupeThreshold: 0.8,
    recallTimeoutMs: 1000,
  }, routes);
  assert.equal(core.written.length, 0);
});

checkAsync("链路：加权召回注入（编码任务 + 标签命中提升权重）", async () => {
  const core = makeMockCore({
    hitTags: { "trace-rejected": ["type:rejected_solution"] },
    hits: [
      { refKind: "trace", refId: "trace-rejected", score: 0.4, snippet: "pandas 方案被否决改用 csv" },
      { refKind: "trace", refId: "trace-normal", score: 0.8, snippet: "普通记忆" },
    ],
  });
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: { prepareCall: async () => ({ stream: (async function* () {})() }) },
  };
  // 编码任务：recall 提升 rejected 权重后应排到前面
  const boosted = await t.recallRejectedBoosted(
    core,
    { agentKind: "deepseek-harness", profileId: "default" },
    { id: "sess-1" },
    "写一个 python 脚本",
    { recallTimeoutMs: 1000, recallTopK: 6, boostFactor: 3, contextMaxChars: 3000 },
    undefined,
  );
  assert.ok(boosted.includes("<retrospect_context>"));
  const rejectedLineIndex = boosted.indexOf("rejected_solution");
  const normalLineIndex = boosted.indexOf("普通记忆");
  assert.ok(rejectedLineIndex !== -1 && normalLineIndex !== -1);
  assert.ok(rejectedLineIndex < normalLineIndex, "boosted rejected 应排前");
  assert.ok(boosted.includes("(score 1.200"), "0.4 × 3 = 1.200");
});

check("链路：用户文本提取跳过插件注入", () => {
  const messages = [
    { role: "user", source: { kind: "plugin" }, content: [{ type: "text", text: "<retrospect_context>...</retrospect_context>" }] },
    { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "帮我修一下这个报错" }] },
  ];
  assert.equal(t.userTextFromMessages(messages), "帮我修一下这个报错");
});

// ---------- 结果 ----------
await Promise.allSettled(pendingAsync);
console.log("");
console.log(`passed: ${passed}, failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
