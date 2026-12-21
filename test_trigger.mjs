// trigger.js（Cloudflare Worker）的本地回归测试。
// 不依赖网络：用假 fetch 按 URL 路由，覆盖 dispatch、工作流状态守卫、心跳提交。
// 用法: node test_trigger.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "trigger.js"), "utf8");
// 仓库没有 package.json(type=module)，借 data URL 把 trigger.js 当 ES 模块载入
const { default: worker } = await import(
  "data:text/javascript;charset=utf-8," + encodeURIComponent(source)
);

const API_URL = "https://api.github.com/repos/wangdaguo-tester/new-bond-reminder";

function fakeResp(status, bodyText = "", isJson = false, jsonValue = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return bodyText;
    },
    async json() {
      if (isJson) return jsonValue;
      throw new Error("not json");
    },
  };
}

function daysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

/**
 * 构造按路由响应的假 fetch。
 * options:
 *   dispatchStatus: /dispatches 的状态码
 *   state / stateStatus: 工作流状态查询的返回值与状态码
 *   heartbeat: null(文件不存在) 或 { date, sha }
 *   fetchErrorAt: 让匹配的 URL 抛异常（模拟网络错误）
 */
function makeFetch(options = {}) {
  const {
    dispatchStatus = 204,
    state = "active",
    stateStatus = 200,
    heartbeat = null,
    putStatus = 201,
    fetchErrorAt = null,
  } = options;
  const calls = [];

  const impl = async (url, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    const call = { url, method, body: opts.body, headers: opts.headers || {} };
    calls.push(call);

    if (fetchErrorAt && url.includes(fetchErrorAt)) {
      throw new Error("connection reset");
    }
    if (url.endsWith("/dispatches")) {
      return fakeResp(dispatchStatus, dispatchStatus === 204 ? "" : "Not Found");
    }
    if (url.includes("/actions/workflows/schedule.yml")) {
      return fakeResp(
        stateStatus,
        JSON.stringify({ state }),
        stateStatus === 200,
        { state }
      );
    }
    if (url.includes("/contents/.github/heartbeat.txt")) {
      if (method === "PUT") {
        return fakeResp(putStatus, putStatus >= 300 ? "forbidden" : "");
      }
      if (!heartbeat) return fakeResp(404, "Not Found");
      return fakeResp(
        200,
        `{"sha":"${heartbeat.sha}","content":"${btoa(heartbeat.date + "\n")}"}`,
        true,
        { sha: heartbeat.sha, content: btoa(heartbeat.date + "\n") }
      );
    }
    if (url.includes("sctapi.ftqq.com")) {
      return fakeResp(200, '{"code":0}', true, { code: 0 });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };

  return { impl, calls };
}

const FULL_ENV = {
  GITHUB_OWNER: "wangdaguo-tester",
  GITHUB_REPO: "new-bond-reminder",
  GITHUB_TOKEN: "t",
  SERVERCHAN_SENDKEY: "SK",
};

async function run(env, fetchOptions) {
  const fake = makeFetch(fetchOptions);
  const previous = globalThis.fetch;
  globalThis.fetch = fake.impl;
  try {
    await worker.scheduled({}, env, {});
  } finally {
    globalThis.fetch = previous;
  }
  return fake;
}

const alertsOf = (calls) =>
  calls.filter((c) => c.url.includes("sctapi.ftqq.com"));
const dispatchOf = (calls) =>
  calls.filter((c) => c.url.endsWith("/dispatches"));
const stateCalls = (calls) =>
  calls.filter((c) => c.url.includes("/actions/workflows/"));
const getHeartbeatCalls = (calls) =>
  calls.filter(
    (c) => c.url.includes("/contents/.github/heartbeat.txt") && c.method === "GET"
  );
const putHeartbeatCalls = (calls) =>
  calls.filter(
    (c) => c.url.includes("/contents/.github/heartbeat.txt") && c.method === "PUT"
  );

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("缺仓库坐标或 token 时只告警,不打 GitHub", async () => {
  const { calls } = await run(
    { GITHUB_TOKEN: "t", SERVERCHAN_SENDKEY: "SK" },
    {}
  );
  assert.equal(calls.filter((c) => c.url.includes("api.github.com")).length, 0);
  assert.equal(alertsOf(calls).length, 1);
});

test("dispatch 返回 404 时发告警且带状态码", async () => {
  const { calls } = await run(FULL_ENV, { dispatchStatus: 404 });
  assert.equal(dispatchOf(calls).length, 1);
  assert.equal(alertsOf(calls).length, 1);
  assert.match(alertsOf(calls)[0].body.get("desp"), /404/);
});

test("dispatch 抛异常时告警且不崩", async () => {
  const { calls } = await run(FULL_ENV, { fetchErrorAt: "/dispatches" });
  assert.equal(alertsOf(calls).length, 1);
  assert.match(alertsOf(calls)[0].body.get("desp"), /connection reset/);
});

test("正常路径:确认 active、创建心跳文件、不告警", async () => {
  const { calls } = await run(FULL_ENV, { heartbeat: null });
  assert.equal(alertsOf(calls).length, 0);

  const dispatch = dispatchOf(calls);
  assert.equal(dispatch.length, 1);
  assert.equal(dispatch[0].body, '{"event_type":"check-new-bonds"}');
  assert.equal(dispatch[0].headers.Authorization, "Bearer t");

  assert.equal(stateCalls(calls).length, 1);
  assert.equal(getHeartbeatCalls(calls).length, 1);
  const puts = putHeartbeatCalls(calls);
  assert.equal(puts.length, 1);
  const payload = JSON.parse(puts[0].body);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(atob(payload.content).trim(), today);
  assert.equal(payload.sha, undefined);
  assert.match(payload.message, new RegExp(today));
});

test("工作流被禁用(disabled_inactivity)时发告警并给出修复提示", async () => {
  const { calls } = await run(FULL_ENV, {
    state: "disabled_inactivity",
    heartbeat: null,
  });
  assert.equal(dispatchOf(calls).length, 1);
  assert.equal(alertsOf(calls).length, 1);
  const desp = alertsOf(calls)[0].body.get("desp");
  assert.match(desp, /disabled_inactivity/);
  assert.match(desp, /schedule\.yml/);
  // 已禁用时不再浪费时间写心跳
  assert.equal(putHeartbeatCalls(calls).length, 0);
});

test("心跳文件 10 天内:不重复提交", async () => {
  const { calls } = await run(FULL_ENV, {
    heartbeat: { date: daysAgo(10), sha: "abc" },
  });
  assert.equal(alertsOf(calls).length, 0);
  assert.equal(getHeartbeatCalls(calls).length, 1);
  assert.equal(putHeartbeatCalls(calls).length, 0);
});

test("心跳文件超过 30 天:带上 sha 更新", async () => {
  const { calls } = await run(FULL_ENV, {
    heartbeat: { date: daysAgo(45), sha: "abc" },
  });
  assert.equal(alertsOf(calls).length, 0);
  const puts = putHeartbeatCalls(calls);
  assert.equal(puts.length, 1);
  const payload = JSON.parse(puts[0].body);
  assert.equal(payload.sha, "abc");
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(atob(payload.content).trim(), today);
});

test("状态查询 500 时只记日志,不影响 dispatch 与心跳、不误报告警", async () => {
  const { calls } = await run(FULL_ENV, {
    stateStatus: 500,
    heartbeat: { date: daysAgo(10), sha: "abc" },
  });
  assert.equal(dispatchOf(calls).length, 1);
  assert.equal(alertsOf(calls).length, 0);
  assert.equal(getHeartbeatCalls(calls).length, 1);
});

test("心跳提交失败(403)时只记日志,不告警不抛异常", async () => {
  const { calls } = await run(FULL_ENV, {
    heartbeat: null,
    putStatus: 403,
  });
  assert.equal(alertsOf(calls).length, 0);
  assert.equal(putHeartbeatCalls(calls).length, 1);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`[PASS] ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`[FAIL] ${name}`);
    console.log(`       ${e.stack || e}`);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
