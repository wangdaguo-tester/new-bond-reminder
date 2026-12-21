// 定时触发 GitHub 的新债检查。
//
// 环境变量:
//   GITHUB_OWNER / GITHUB_REPO  见 wrangler.toml 的 [vars]
//   GITHUB_TOKEN                wrangler secret put(需 Contents: Read and write)
//   SERVERCHAN_SENDKEY          wrangler secret put,失败时用来推微信告警
//
// 为什么失败要告警:这条链曾经在 2026-08-17 之后静默失效一个多月 ——
// 只打一行日志,没有任何人看得见。告警是让"链坏了"这件事自己冒出来的唯一方式。
//
// 2026-11-23 又静默失效一次:仓库超过 60 天没有提交活动,GitHub 自动把
// schedule.yml 和 watchdog.yml 标成 disabled_inactivity,但 dispatches 接口
// 对已禁用的工作流仍返回 204,只靠 HTTP 状态码看不出问题。所以这里补两道保险:
//   1. dispatch 后查一次工作流状态,不是 active 就发微信告警;
//   2. 每 30 天通过 Contents API 提交一次心跳文件,保持仓库有活动不被禁用。

// 只有这三个缺失才该中止:它们任一为空,dispatch 都不可能成功。
// SERVERCHAN_SENDKEY 刻意不在这里 —— 告警是辅助设施,没配它顶多是失败时没人喊,
// 绝不能因为缺一个告警 key 就把真正的提醒一起掐掉。
const REQUIRED = ["GITHUB_OWNER", "GITHUB_REPO", "GITHUB_TOKEN"];

const API = "https://api.github.com";
// 主链工作流;它被禁用时 repository_dispatch 不会真正创建运行
const PRIMARY_WORKFLOW = "schedule.yml";
// 心跳文件与间隔:GitHub 在仓库 60 天无活动后禁用定时工作流,30 天留足余量
const HEARTBEAT_PATH = ".github/heartbeat.txt";
const HEARTBEAT_INTERVAL_DAYS = 30;

function apiHeaders(env, extra = {}) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "cloudflare-bond-reminder/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
    ...extra,
  };
}

async function alert(env, text) {
  if (!env.SERVERCHAN_SENDKEY) {
    console.error("[alert] 没有 SERVERCHAN_SENDKEY,无法推送告警(仅记录日志)");
    return;
  }

  const body = new URLSearchParams({
    title: "⚠️ 打新债提醒:早上触发失败",
    desp: text,
  });

  try {
    const resp = await fetch(`https://sctapi.ftqq.com/${env.SERVERCHAN_SENDKEY}.send`, {
      method: "POST",
      body,
    });
    if (!resp.ok) {
      console.error(`[alert] Server酱返回 ${resp.status}`);
    }
  } catch (e) {
    console.error(`[alert] 告警发送异常: ${e}`);
  }
}

/** 查询主链工作流的状态;查询失败返回 null(由调用方决定是否告警)。 */
async function fetchWorkflowState(env) {
  try {
    const resp = await fetch(
      `${API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${PRIMARY_WORKFLOW}`,
      { headers: apiHeaders(env) }
    );
    if (!resp.ok) {
      console.error(`[guard] 查询工作流状态失败: HTTP ${resp.status}`);
      return null;
    }
    const data = await resp.json();
    return typeof data?.state === "string" ? data.state : null;
  } catch (e) {
    console.error(`[guard] 查询工作流状态异常: ${e}`);
    return null;
  }
}

/**
 * 必要时提交心跳文件,保证仓库不会连续 60 天无活动而被 GitHub 禁用定时工作流。
 * 失败只记日志,不影响当天的 dispatch。
 */
async function keepRepositoryActive(env) {
  const url = `${API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${HEARTBEAT_PATH}`;
  try {
    const getResp = await fetch(url, { headers: apiHeaders(env) });
    let sha;
    let lastDate = null;

    if (getResp.ok) {
      const data = await getResp.json();
      if (typeof data?.content !== "string") {
        console.error("[keepalive] 心跳文件响应缺少 content,跳过");
        return;
      }
      sha = data.sha;
      const text = atob(data.content.replace(/\s+/g, ""));
      const match = text.match(/\d{4}-\d{2}-\d{2}/);
      if (match) lastDate = match[0];
    } else if (getResp.status !== 404) {
      console.error(`[keepalive] 读取心跳文件失败: HTTP ${getResp.status}`);
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    if (lastDate) {
      const ageDays = (Date.parse(today) - Date.parse(lastDate)) / 86400000;
      if (Number.isFinite(ageDays) && ageDays < HEARTBEAT_INTERVAL_DAYS) {
        return;
      }
    }

    const payload = {
      message: `chore: heartbeat ${today}`,
      content: btoa(`${today}\n`),
    };
    if (sha) payload.sha = sha;

    const putResp = await fetch(url, {
      method: "PUT",
      headers: apiHeaders(env, { "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });
    if (!putResp.ok) {
      console.error(`[keepalive] 提交心跳失败: HTTP ${putResp.status}`);
      return;
    }
    console.log(`[keepalive] 已提交心跳 ${today}(防 60 天无活动自动禁用)`);
  } catch (e) {
    console.error(`[keepalive] 心跳异常: ${e}`);
  }
}

export default {
  async scheduled(event, env, ctx) {
    // 缺变量要立刻说出来。以前这里会安静地拼出 /repos/undefined/undefined/...,
    // 收到 404 只打一行日志,于是整条链失效了没人知道。
    const missing = REQUIRED.filter((key) => !env[key]);
    if (missing.length > 0) {
      const msg = `缺少环境变量:${missing.join(", ")}。检查 wrangler.toml 的 [vars] 和 wrangler secret list。`;
      console.error(`[ERROR] ${msg}`);
      await alert(env, msg);
      return;
    }

    const url = `${API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/dispatches`;

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: apiHeaders(env),
        body: JSON.stringify({ event_type: "check-new-bonds" }),
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const msg =
          `GitHub 触发失败 [${resp.status}] ${text || "(no body)"}\n\n` +
          `401/403 多为 GITHUB_TOKEN 过期或权限不足(需 Contents: Read and write);404 多为仓库名不对。`;
        console.error(`[ERROR] ${msg}`);
        await alert(env, msg);
        return;
      }

      // dispatch 接口对已禁用的工作流也返回 204,必须再确认工作流是 active
      const state = await fetchWorkflowState(env);
      if (state !== null && state !== "active") {
        const msg =
          `GitHub 工作流 ${PRIMARY_WORKFLOW} 未被启用(状态: ${state})。\n\n` +
          `dispatch 虽然返回成功,但工作流不会真正运行,今天不会有新债提醒。\n` +
          `请到仓库 Actions 页面重新启用该工作流,或运行:\n` +
          `gh workflow enable ${PRIMARY_WORKFLOW}`;
        console.error(`[ERROR] 工作流状态异常: ${state}`);
        await alert(env, msg);
        return;
      }
      if (state === null) {
        console.error("[WARN] 无法确认工作流状态,继续执行");
      }

      await keepRepositoryActive(env);

      console.log(`[OK] 已触发 ${env.GITHUB_OWNER}/${env.GITHUB_REPO} 的新债检查`);
    } catch (e) {
      const msg = `请求 GitHub 异常: ${e}`;
      console.error(`[ERROR] ${msg}`);
      await alert(env, msg);
    }
  },
};
