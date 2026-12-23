// Claude Code -> ZECTRIX NOTE4 状态板服务
// 接收 Claude Code hooks 事件，合成状态，渲染 400x300 单色图并推送到极趣云。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LocalClient, discoverDevices } from "./localpush.mjs";
import { SdkLocalClient, startConnectionRequestListener } from "./sdkpush.mjs";
import { SOUNDS, loadSound } from "./sounds.mjs";
import { Decoder } from "@evan/opus";
import { readBalance, setManualBalance, calibrateTodaySpent, invalidateBalanceCache } from "./balance.mjs";
import { readCost } from "./cost.mjs";
import { readAgyQuota } from "./agy-quota.mjs";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(DIR, "config.json");
const CACHE_DIR = path.join(DIR, "cache");
const LOG_PATH = path.join(DIR, "board.log");
const OUT_PNG = path.join(CACHE_DIR, "board.png");
const PID_PATH = path.join(CACHE_DIR, "server.pid");
const CLOUD = "https://cloud.zectrix.com";
const TZ = "Asia/Shanghai";

fs.mkdirSync(CACHE_DIR, { recursive: true });

const DEFAULTS = {
  port: 8790,
  apiKey: "",
  deviceId: "",
  pageId: "1",
  syncInterval: 10,
  minPushSec: 60,
  python: "python",
  idleResetMin: 30,
  transport: "auto",
  deviceIp: "",
  localFormat: "gray16",
  localMinPushSec: 20,
  permissionWaitSec: 45,
  // Agent 提问（原生 AskUserQuestion）是否推到面板作答（默认关闭，配置化启用）。
  // false：不阻塞、不推面板作答页，只保留声音提醒，由用户在 Agent 里操作。
  askOnPanel: false,
  // 面板提问关闭时是否额外推全屏提醒页（默认 false，只保留提示音不抢屏）
  askNoticeOnPanel: false,
  soundEnabled: true,
  // 一轮完成 / 会话结束时是否播放完成音
  doneSound: true,
  // 提示音播放音量，设备协议范围 0～100
  soundVolume: 100,
  // 完成页：一轮结束后是否切到天气页
  donePage: "weather",   // weather | status（status = 保持原来的状态页）
  // 结束事件后等几秒再切天气页，让「本轮已完成」先显示出来
  donePageDelaySec: 5,
  // 天气页停留秒数。0 = 常驻屏保，直到有新事件才退出
  donePageSec: 0,
  // 天气页语言与城市（留空则用天气项目自己的设置）
  weatherLang: "zh",
  weatherCity: "",
  weatherQuery: "",
  // 天气图缓存秒数，避免每次完成都请求接口
  weatherTtlSec: 900,
  timerWarnSec: 120,
  // 云端天气墨卡：把天气图推到极趣云，电脑关机后设备仍能显示
  // 空闲多久后释放设备管理权（秒）。释放后设备回到本地页（天气墨卡），
  // 屏幕不再被 PC 的远程模式占住。有新的 Agent 事件时会自动重新接管。
  idleReleaseSec: 120,
  // 天气屏保的宽限期（秒）：到点后同样交还设备，避免一直占着远程模式
  donePageHoldSec: 300,
  cloudPageId: "2",          // 推到哪个墨卡页面（1-5）
  cloudWeatherEnabled: true, // 是否启用云端天气推送
  cloudWeatherIntervalMin: 60, // 云端天气刷新间隔（分钟）
  balance: {
    enabled: true,
    label: "账户余额",
    currency: "¥",
    source: "manual",
    value: null,
    ttlSec: 600,
  },
};
let cfg = { ...DEFAULTS };
try { cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) }; } catch {}

function saveConfig() { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8"); }

/** 对外暴露配置时脱敏：顶层 apiKey 与 balance.apiKey 都不能原样返回 */
function publicConfig() {
  const out = { ...cfg, apiKey: cfg.apiKey ? "***" : "" };
  if (out.balance) out.balance = { ...out.balance, apiKey: out.balance.apiKey ? "***" : "" };
  return out;
}

function log(...parts) {
  const line = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, hour12: false, dateStyle: "short", timeStyle: "medium" }).format(new Date()) + "  " + parts.join(" ");
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > 2 * 1024 * 1024) fs.renameSync(LOG_PATH, LOG_PATH + ".1");
  } catch {}
  fs.appendFileSync(LOG_PATH, line + "\n", "utf8");
}

// 全局异常防护：避免偶发 UDP 超时或子进程异常直接杀掉常驻服务
process.on("unhandledRejection", (reason) => {
  const msg = reason && reason.stack ? reason.stack : String(reason);
  try { log("unhandledRejection:", String(reason?.message || reason)); } catch {}
  try { console.error("[unhandledRejection]", msg); } catch {}
});
process.on("uncaughtException", (err) => {
  const msg = err && err.stack ? err.stack : String(err);
  try { log("uncaughtException:", String(err?.message || err)); } catch {}
  try { console.error("[uncaughtException]", msg); } catch {}
});

const hhmm = (ts = Date.now()) => new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: TZ }).format(new Date(ts));
const dayKey = (ts = Date.now()) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: TZ }).format(new Date(ts));

function elapsed(start, end = Date.now()) {
  const s = Math.max(0, Math.round((end - start) / 1000));
  if (s < 60) return s + "s";
  const m = Math.round(s / 60);
  if (m < 60) return m + "m";
  return Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0") + "m";
}

// ---------------- 状态 ----------------
const sessions = new Map();
const today = { day: dayKey(), tools: 0, sessions: 0, startedAt: 0 };

function rollDay() {
  const d = dayKey();
  if (today.day !== d) { today.day = d; today.tools = 0; today.sessions = 0; }
}

const VERB = {
  Bash: "执行命令", Read: "读取文件", Edit: "修改文件", MultiEdit: "修改文件", Write: "写入文件",
  NotebookEdit: "改笔记本", Grep: "搜索代码", Glob: "查找文件", LS: "浏览目录", Task: "派发子任务",
  WebFetch: "抓取网页", WebSearch: "联网搜索", TodoWrite: "更新任务清单",
  AskUserQuestion: "向你提问", BashOutput: "查看进程输出", KillShell: "结束进程",
  SlashCommand: "执行命令", Skill: "调用技能", exit_plan_mode: "提交计划",
};

function summarize(toolName, input) {
  if (!input || typeof input !== "object") return "";
  const pick = (v, n = 64) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const base = (p) => String(p || "").split(/[\\/]/).filter(Boolean).pop() || "";
  switch (toolName) {
    case "Bash": return pick(input.command, 90);
    case "Read": case "Write": case "Edit": case "MultiEdit": case "NotebookEdit": return pick(base(input.file_path || input.notebook_path));
    case "Grep": return pick(input.pattern, 60);
    case "Glob": return pick(input.pattern, 60);
    case "Task": return pick(input.description || input.subagent_type, 60);
    case "WebFetch": { try { return new URL(input.url).hostname; } catch { return pick(input.url, 60); } }
    case "WebSearch": return pick(input.query, 60);
    case "Skill": return pick(input.skill || input.name, 60);
    default: return pick(JSON.stringify(input), 70);
  }
}

function projectOf(cwd) {
  if (!cwd) return "";
  return String(cwd).split(/[\\/]/).filter(Boolean).pop() || String(cwd);
}

function touch(sid) {
  const s = sessions.get(sid);
  if (s) s.lastSeen = Date.now();
  return s;
}

const AGENT_META = {
  "claude-code": { id: "claude-code", tag: "CC", name: "Claude Code" },
  "antigravity": { id: "antigravity", tag: "AGY", name: "Antigravity" },
  "codex":       { id: "codex",       tag: "CDX", name: "Codex" },
  "cursor":      { id: "cursor",      tag: "CUR", name: "Cursor" },
  "gemini":      { id: "gemini",      tag: "GEM", name: "Gemini" },
  "opencode":    { id: "opencode",    tag: "OC",  name: "OpenCode" },
};

function resolveAgent(rawAgent) {
  const k = String(rawAgent || "").trim().toLowerCase();
  if (!k) return { id: "unknown", tag: "AGT", name: "Agent" };
  if (AGENT_META[k]) return AGENT_META[k];
  if (k.includes("claude") || k === "cc") return AGENT_META["claude-code"];
  if (k.includes("anti") || k === "agy") return AGENT_META["antigravity"];
  if (k.includes("codex") || k === "cdx") return AGENT_META["codex"];
  if (k.includes("cursor")) return AGENT_META["cursor"];
  if (k.includes("gemini")) return AGENT_META["gemini"];
  if (k.includes("opencode")) return AGENT_META["opencode"];
  const tag = k.replace(/[^a-z0-9]/g, "").slice(0, 3).toUpperCase() || "AGT";
  return { id: k, tag, name: String(rawAgent).trim().slice(0, 16) };
}

function sessionSourceLabel(sid, fallbackAgent = "", fallbackProject = "") {
  const s = sid ? sessions.get(sid) : null;
  const tag = (s && s.agentTag) || (fallbackAgent ? resolveAgent(fallbackAgent).tag : "");
  const proj = (s && s.project) || fallbackProject || "";
  if (tag && proj) return "[" + tag + "] " + proj;
  if (tag) return "[" + tag + "]";
  return proj;
}

function hasOtherActiveSession(excludeSid = "") {
  for (const [sid, s] of sessions) {
    if (excludeSid && sid === excludeSid) continue;
    if (s.status === "running" || s.status === "waiting") return true;
  }
  return false;
}

const EVENT_MAP = {
  sessionstart: "SessionStart", userpromptsubmit: "UserPromptSubmit", agentthinking: "AgentThinking",
  pretooluse: "PreToolUse", posttooluse: "PostToolUse", notification: "Notification",
  permissionrequest: "PermissionRequest", stop: "Stop", sessionend: "SessionEnd",
};
function normEvent(e) {
  const k = String(e || "").replace(/[-_\s]/g, "").toLowerCase();
  return EVENT_MAP[k] || e;
}

function pushRecent(s, action, target, done = false) {
  if (!s.recent) s.recent = [];
  s.recent.unshift({ t: hhmm(), text: (action + " " + (target || "")).trim().slice(0, 48), done });
  if (s.recent.length > 6) s.recent.length = 6;
}

function clearApprovalTimer(s) {
  if (s && s.approvalTimer) {
    clearTimeout(s.approvalTimer);
    s.approvalTimer = null;
  }
}

function armApprovalWatchdog(s, kind) {
  clearApprovalTimer(s);
  // Antigravity 无原生 PermissionRequest 事件，仅对确定需要人工回复的 ask_question 触发提醒，避免长命令误报
  if (kind !== "question") return;
  s.status = "waiting";
  s.activity = "向你提问";
  log("agy approval immediate:", s.project, "question");
  if (cfg.soundEnabled !== false) {
    playSound("question").catch((e) => log("agy question sound failed", String(e.message || e)));
  }
  pushNow(0).catch(() => {});
}

function applyEvent(rawEv, body, agentHint = "") {
  const ev = normEvent(rawEv);
  rollDay();
  const sid = body.session_id || "unknown";
  const cwd = body.cwd || "";
  const ag = resolveAgent(body.agent || agentHint);
  let s = sessions.get(sid);
  if (!s && ev !== "SessionEnd") {
    s = {
      sid,
      agent: ag.id,
      agentTag: ag.tag,
      agentName: ag.name,
      model: body.model || (ag.id === "claude-code" ? modelName : ""),
      project: projectOf(cwd),
      cwd,
      status: "idle",
      activity: "",
      detail: "",
      lastPrompt: "",
      startedAt: Date.now(),
      lastSeen: Date.now(),
      tools: 0,
      recent: [],
    };
    sessions.set(sid, s);
    today.sessions++;
    if (sessions.size > 12) {
      const oldest = [...sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
      clearApprovalTimer(oldest);
      sessions.delete(oldest.sid);
    }
  }
  if (!s) return;

  s.lastSeen = Date.now();
  if (ag.id !== "unknown") { s.agent = ag.id; s.agentTag = ag.tag; s.agentName = ag.name; }
  if (body.model) s.model = String(body.model);
  else if (!s.model && s.agent === "claude-code" && modelName) s.model = modelName;
  if (cwd) { s.cwd = cwd; s.project = projectOf(cwd); }

  lastActiveAt = Date.now();
  idleReleased = false;
  if (s.agent && s.agent !== "unknown") lastAgentId = s.agent;
  switch (ev) {
    case "SessionStart":
      s.status = "idle"; s.activity = "会话已开始"; s.detail = ""; s.startedAt = Date.now(); s.tools = 0;
      break;
    case "UserPromptSubmit": {
      const p = String(body.prompt || "").replace(/\s+/g, " ").trim().slice(0, 120);
      s.status = "running";
      s.activity = "收到新指令";
      s.detail = p;
      if (p) s.lastPrompt = p;
      pushRecent(s, "收到指令", p.slice(0, 28));
      break;
    }
    case "AgentThinking": {
      // Antigravity PreInvocation 等：每轮工具调用前都会触发，按 prompt 去重避免把真实工具动作刷掉
      const p = String(body.prompt || "").replace(/\s+/g, " ").trim().slice(0, 120);
      s.status = "running";
      if (p && p !== s.lastPrompt) {
        s.lastPrompt = p;
        s.activity = "收到新指令";
        s.detail = p;
        pushRecent(s, "收到指令", p.slice(0, 28));
      } else if (!s.activity || s.activity === "会话已开始" || s.activity === "本轮已完成") {
        s.activity = "思考中";
        s.detail = p || s.detail || "";
      }
      break;
    }
    case "PreToolUse":
      clearApprovalTimer(s);
      s.status = "running";
      s.activity = VERB[body.tool_name] || ("调用 " + (body.tool_name || "工具"));
      s.detail = summarize(body.tool_name, body.tool_input);
      pushRecent(s, s.activity, s.detail);
      if (body.mayNeedApproval) armApprovalWatchdog(s, body.mayNeedApproval);
      break;
    case "PostToolUse":
      clearApprovalTimer(s);
      s.status = "running";
      s.tools++; today.tools++;
      if (s.detail && !s.detail.startsWith("已完成")) {
        s.detail = "已完成　" + s.detail.slice(0, 60);
      }
      if (s.recent && s.recent[0] && !s.recent[0].done) s.recent[0].done = true;
      break;
    case "Notification":
      s.status = "waiting";
      s.activity = "需要你处理";
      s.detail = String(body.message || (s.agentName + " 需要你的响应")).replace(/\s+/g, " ").slice(0, 120);
      break;
    case "PermissionRequest":
      s.status = "waiting";
      s.activity = "等待授权";
      s.detail = (VERB[body.tool_name] || body.tool_name || "工具") + "　" + summarize(body.tool_name, body.tool_input);
      break;
    case "Stop":
      clearApprovalTimer(s);
      s.status = "done";
      s.activity = "本轮已完成";
      s.detail = "工具调用 " + s.tools + " 次　用时 " + elapsed(s.startedAt);
      // 一轮工作结束：保留完成音，仅当无其他活跃 Agent 时才切天气屏保
      playDoneSound("Stop", sid);
      break;
    case "SessionEnd": {
      const prevStatus = s ? s.status : "";
      clearApprovalTimer(s);
      sessions.delete(sid);
      // 已通过 Stop 播报过完成（done）或从未干活（idle/未知）的会话不再重复响铃与重推完成页；
      // 仅当会话在 running/waiting 态直接结束（未走 Stop）时才由 SessionEnd 兜底提醒一次
      if (prevStatus === "running" || prevStatus === "waiting") {
        playDoneSound("SessionEnd", sid);
      } else {
        log("session end silent (" + (prevStatus || "none") + "):", sid);
      }
      break;
    }
    default:
      break;
  }
}

const RANK = { waiting: 3, running: 2, done: 1, error: 1, idle: 0, offline: 0 };

function serializeSession(s, now) {
  return {
    sid: s.sid,
    agent: s.agent || "unknown",
    agentTag: s.agentTag || "AGT",
    agentName: s.agentName || "Agent",
    model: s.model || "",
    project: s.project || "未命名",
    status: s.status || "idle",
    activity: s.activity || "",
    detail: s.detail || "",
    tools: s.tools || 0,
    startedAt: hhmm(s.startedAt),
    elapsed: elapsed(s.startedAt, s.status === "done" ? s.lastSeen : now),
    recent: (s.recent || []).slice(0, 5),
  };
}

function getShownSessions(now = Date.now()) {
  const ttl = cfg.idleResetMin * 60 * 1000;
  for (const [sid, s] of sessions) {
    if (now - s.lastSeen > ttl) {
      clearApprovalTimer(s);
      sessions.delete(sid);
    }
  }
  const list = [...sessions.values()];
  // 排序规则：等待 > 运行 > 完成/出错 > 空闲，同级取最近活跃
  const sortedSessions = list.slice().sort((a, b) => (RANK[b.status] - RANK[a.status]) || (b.lastSeen - a.lastSeen));
  const keepMs = Math.max(30, Number(cfg.doneKeepSec || 180)) * 1000;
  return sortedSessions.filter(
    (s) => s.status === "waiting" || s.status === "running" || now - s.lastSeen < keepMs
  );
}

function isDeepSeekModel(m) {
  return /deepseek/i.test(String(m || ""));
}

function detectBillingMode(shown) {
  loadModelName();
  const claudeDS = isDeepSeekModel(modelName);
  const hasAgy = shown.some((s) => s.agent === "antigravity");
  const hasCC = shown.some((s) => s.agent === "claude-code");
  const ccModels = shown.filter((s) => s.agent === "claude-code").map((s) => s.model || modelName);
  const ccUsingDS = hasCC && (ccModels.some(isDeepSeekModel) || claudeDS);

  if (hasAgy && ccUsingDS) return "both";
  if (hasAgy && !hasCC) return "gemini";
  if (hasCC) return ccUsingDS ? "deepseek" : "other";
  // 全部空闲时按最近使用的 Agent 决定
  if (lastAgentId === "antigravity" && agyQuotaCache) return "gemini";
  if (lastAgentId === "claude-code") return claudeDS ? "deepseek" : "other";
  return agyQuotaCache ? "gemini" : (claudeDS ? "deepseek" : "other");
}

function resolvePageMeta(shown) {
  const multi = shown.length >= 2;
  const totalPages = multi ? 3 : 2;
  let p = currentPage;
  if (!multi && p >= 2) p = 1;
  if (p < 0 || p >= totalPages) p = 0;
  currentPage = p;
  const pageView = multi
    ? (p === 0 ? "main" : (p === 1 ? "detail" : "stats"))
    : (p === 0 ? "main" : "stats");
  return { page: p, totalPages, pageView };
}

function compose() {
  rollDay();
  loadModelName();
  const now = Date.now();
  const shown = getShownSessions(now);
  const cur = shown[0];
  const pm = resolvePageMeta(shown);

  // Page 2/3 详情页焦点：如果之前选中的 focusSid 还在 shown 里则保持，否则落到首位
  let focusIdx = focusSid ? shown.findIndex((s) => s.sid === focusSid) : -1;
  if (focusIdx < 0) {
    focusIdx = 0;
    focusSid = cur ? cur.sid : "";
  }
  const focus = shown[focusIdx] || null;
  const billingMode = detectBillingMode(shown);
  const defaultStatsView = (billingMode === "gemini") ? "gemini" : (billingMode === "deepseek" ? "deepseek" : (cur && cur.agent === "antigravity" ? "gemini" : "deepseek"));
  const statsView = statsViewOverride || defaultStatsView;
  const claudeDS = isDeepSeekModel(modelName);

  const state = {
    // 没有会话时是「空闲」，不是「未连接」——设备链路可能好好的，
    // 只是 Agent 还没开始干活。真正的断链由 footerRight / 电量框体现。
    status: cur ? cur.status : "idle",
    agent: cur ? (cur.agent || "unknown") : "unknown",
    agentTag: cur ? (cur.agentTag || "AGT") : "",
    agentName: cur ? (cur.agentName || "Agent") : "",
    project: cur ? cur.project : "",
    activity: cur ? cur.activity : "",
    detail: cur ? cur.detail : "",
    stats: {
      sessionTools: cur ? cur.tools : 0,
      sessions: shown.length,
      waiting: shown.filter((s) => s.status === "waiting").length,
      running: shown.filter((s) => s.status === "running").length,
      done: shown.filter((s) => s.status === "done").length,
      todayTools: today.tools,
      startedAt: cur ? hhmm(cur.startedAt) : "--:--",
      elapsed: cur ? elapsed(cur.startedAt, cur.status === "done" ? cur.lastSeen : now) : "--",
    },
    // 多 Agent 卡片矩阵与详情页共用完整会话列表（最多携带 8 个，前端按需展示前 4 张）
    sessionList: shown.slice(0, 8).map((s) => serializeSession(s, now)),
    focusSession: focus ? serializeSession(focus, now) : null,
    focusIndex: shown.length ? focusIdx + 1 : 0,
    focusTotal: shown.length,
    updatedAt: hhmm(now),
    page: pm.page,
    totalPages: pm.totalPages,
    pageView: pm.pageView,
    balance: balanceCache,
    cost: costCache,
    agyQuota: agyQuotaCache,
    billingMode,
    statsView,
    claudeModel: modelName,
    claudeIsDeepSeek: claudeDS,
    model: (cur && cur.model) || (cur && cur.agent === "claude-code" ? modelName : ""),
    // 顶栏电量：battery 为 null 表示未知（旧固件或还没查到）
    battery: batteryCache ? {
      percent: batteryCache.battery,
      charging: batteryCache.charging,
      rssi: batteryCache.rssi,
      at: batteryCache.at,
    } : null,
    timer: timer ? {
      remaining: mmss(timer.endAt - now),
      minutes: Math.ceil((timer.endAt - now) / 60000),
      label: timer.label,
      warning: timer.endAt - now <= cfg.timerWarnSec * 1000 && timer.endAt > now,
    } : null,
    recent: cur ? (cur.recent || []).slice(0, 4) : [],
    // 提问提醒页：有值时渲染层画提醒页而不是状态页
    askNotice: askNotice ? {
      agentTag: askNotice.agentTag || "",
      project: askNotice.project,
      count: askNotice.questions.length,
      question: (askNotice.questions[0] && askNotice.questions[0].text) || "",
      header: (askNotice.questions[0] && askNotice.questions[0].header) || "",
      options: (askNotice.questions[0] && askNotice.questions[0].opts) || [],
      since: hhmm(askNotice.at),
    } : null,
    footerRight: meta.lastError ? "推送失败" : (meta.lastTransport === "local" ? "本地直连" : (cfg.apiKey && cfg.deviceId ? cfg.syncInterval + "m 同步" : "待绑定")),
  };
  return state;
}

// ---------------- 渲染 + 推送 ----------------
const meta = { lastPush: 0, lastHash: "", lastError: "", pushing: false, dirty: false, nextTry: 0, lastState: null, lastTransport: "" };
let localCooldownUntil = 0;

function fingerprint(state) {
  const t = state.timer ? state.timer.minutes : 0;
  const key = JSON.stringify([state.status, state.agent, state.project, state.activity, state.detail, state.stats, state.sessionList, state.focusSession, state.billingMode, state.statsView, state.agyQuota?.gemini, t, state.page, state.askNotice, state.battery]);
  return crypto.createHash("md5").update(key).digest("hex");
}

let renderSeq = 0;

function renderPng(state, { writeBoard = true } = {}) {
  const seq = ++renderSeq;
  const inJson = path.join(CACHE_DIR, `render-in-${process.pid}-${seq}.json`);
  const tmpPng = path.join(CACHE_DIR, `render-out-${process.pid}-${seq}.png`);
  const errPath = path.join(CACHE_DIR, `render-err-${process.pid}-${seq}.log`);
  const cleanup = () => {
    try { fs.unlinkSync(inJson); } catch {}
    try { fs.unlinkSync(tmpPng); } catch {}
    try { fs.unlinkSync(errPath); } catch {}
  };
  return new Promise((resolve, reject) => {
    try {
      fs.writeFileSync(inJson, JSON.stringify(state), "utf8");
    } catch (e) {
      cleanup();
      return reject(e);
    }
    // stderr 重定向到文件而不是 pipe：受限环境下带 pipe 的 spawn 会 EPERM，
    // 而 EPERM 是同步抛出的未捕获异常，会直接杀掉整个服务。
    let fd = null;
    try { fd = fs.openSync(errPath, "w"); } catch {}
    let p;
    try {
      p = spawn(cfg.python, [path.join(DIR, "render.py"), inJson, tmpPng], {
        windowsHide: true,
        stdio: ["ignore", "ignore", fd === null ? "ignore" : fd],
      });
    } catch (e) {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      cleanup();
      return reject(e);
    }
    p.on("error", (e) => {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      cleanup();
      reject(e);
    });
    p.on("close", (code) => {
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      if (code !== 0) {
        let err = "";
        try { err = fs.readFileSync(errPath, "utf8").slice(0, 300); } catch {}
        cleanup();
        return reject(new Error("render exit " + code + " " + err));
      }
      try {
        const pngBuf = fs.readFileSync(tmpPng);
        if (writeBoard) fs.writeFileSync(OUT_PNG, pngBuf);
        cleanup();
        resolve(pngBuf);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  });
}

async function fetchCloudJson(url, options = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status + " " + text.slice(0, 200));
    let js;
    try {
      js = JSON.parse(text);
    } catch {
      throw new Error("云端返回非 JSON: " + text.slice(0, 160));
    }
    if (js.code !== 0) throw new Error("code=" + js.code + " " + (js.msg || text.slice(0, 120)));
    return js;
  } finally {
    clearTimeout(to);
  }
}

async function pushCloud(buf) {
  if (!cfg.apiKey) throw new Error("未配置 API Key");
  if (!cfg.deviceId) throw new Error("未配置 deviceId");
  const fd = new FormData();
  fd.append("images", new Blob([buf], { type: "image/png" }), "board.png");
  fd.append("pageId", String(cfg.pageId || "1"));
  fd.append("dither", "false");
  const url = CLOUD + "/open/v1/devices/" + encodeURIComponent(cfg.deviceId) + "/display/image";
  return await fetchCloudJson(url, { method: "POST", headers: { "X-API-Key": cfg.apiKey }, body: fd }, 20000);
}

// ---------------- 常驻设备连接（接收按键/录音） ----------------
let link = null;
let linkBusy = false;
// 最近一次「有 Agent 活动」的时间点，用于空闲释放设备管理权
let lastActiveAt = Date.now();
// 是否已因空闲主动释放了设备管理权（防止 tick 空转把设备重新拉起）
let idleReleased = false;
// Page 2/3 详情页当前聚焦的会话 ID
let focusSid = "";
// 当前待决的按键选择（同一时刻只有一个）：上下键移动光标，确认键提交
let choice = null; // { kind, title, items:[{label,value}], cursor, resolve, timer }
let choiceSeq = 0;
let choicePushTimer = null; // 连按上下键时的合并定时器
let choicePushing = false; // 推图进行中
let choicePushAgain = false; // 推图期间又按了键，推完再来一次
// 多题问卷态（原生 AskUserQuestion 一次问多题时使用）：逐题作答 + 统一提交
let survey = null;
let surveyPushTimer = null;
let surveyPushing = false;
let surveyPushAgain = false;
let lastKeyAt = 0;
let permissionActive = false;

/**
 * 「提问提醒页」状态：面板提问开关关闭时，Agent 在会话里弹原生提问框，
 * 面板不参与作答，只负责提醒「现在有个问题等你回答」。
 * 用户回答完（UserPromptSubmit / Stop / 会话结束）后自动退出该页。
 */
let askNotice = null; // { sessionId, project, questions:[{text,header,opts}], at, timer }
let askNoticeTimer = null;

// 完成音去重：Stop 和 SessionEnd 常常前后脚到达，短时间内只响一次
let lastDoneSoundAt = 0;
const DONE_SOUND_GAP_MS = 30000;

// 完成页（天气图）：一轮结束后短暂展示，到点自动退回状态页
let donePage = null;      // { at, timer, error }
let donePageTimer = null;
let donePageDelayTimer = null;
let donePageSeq = 0;
let choiceResultRevertTimer = null;
const WEATHER_PNG = path.join(CACHE_DIR, "weather.png");
// 云端墨卡用的 1bit 版天气图（纯黑白，二值化后依然清晰）
const WEATHER_1BIT_PNG = path.join(CACHE_DIR, "weather-1bit.png");

function cancelDonePage(reason = "") {
  donePageSeq++;
  if (donePageDelayTimer) {
    clearTimeout(donePageDelayTimer);
    donePageDelayTimer = null;
  }
  if (donePageTimer) {
    clearTimeout(donePageTimer);
    donePageTimer = null;
  }
  if (donePage) {
    log("done page dismissed" + (reason ? " by " + reason : ""));
    donePage = null;
  }
}

/**
 * 播放「一轮完成」提示音。
 * 去重时间戳在入口就打上，而不是等建链成功——否则链路抖动时
 * Stop 没响成、SessionEnd 又补响一次，用户会听到重复的完成音。
 * @param {string} from 触发来源，写日志用
 */
function playDoneSound(from, sid = "") {
  if (cfg.doneSound !== false) {
    const now = Date.now();
    if (now - lastDoneSoundAt < DONE_SOUND_GAP_MS) {
      log("done sound skipped (" + from + "), 距上次 " + Math.round((now - lastDoneSoundAt) / 1000) + "s");
    } else {
      lastDoneSoundAt = now;
      playSound("done").catch((e) => log("done sound failed (" + from + ")", String(e.message || e)));
    }
  }
  // 多 Agent 并行保护：保留完成提示音，但只要还有其他活跃 Agent，不切天气屏保抢屏
  if (hasOtherActiveSession(sid)) {
    log("done page skipped (" + from + "): 其他 Agent 仍在运行");
    return;
  }
  // 时序：先让状态页显示「已完成」+ 播声音，等 donePageDelaySec 秒后再切天气页。
  // 直接切会盖掉「本轮已完成」的状态，用户看不到结束反馈。
  const delay = Math.max(0, Number(cfg.donePageDelaySec ?? 5)) * 1000;
  clearTimeout(donePageDelayTimer);
  donePageDelayTimer = setTimeout(() => {
    donePageDelayTimer = null;
    if (choice || survey || askNotice) {
      log("done page skipped (" + from + "): 面板正忙");
      return;
    }
    if (hasOtherActiveSession("")) {
      log("done page skipped (" + from + "): 其他 Agent 仍在运行");
      return;
    }
    showDonePage(from);
  }, delay);
}

/**
 * 渲染 1bit 版天气图（云端墨卡用）。独立进程调用 weather-1bit.py。
 * @returns {Promise<{ok:boolean, city?:string, temp?:string, error?:string}>}
 */
function renderWeather1bit() {
  return new Promise((resolve) => {
    const resultPath = path.join(CACHE_DIR, "weather-1bit-result.json");
    try { fs.unlinkSync(resultPath); } catch {}
    const args = [
      path.join(DIR, "weather-1bit.py"),
      "--output", WEATHER_1BIT_PNG,
      "--result", resultPath,
      "--lang", cfg.weatherLang || "zh",
      "--ttl", String(cfg.weatherTtlSec || 900),
    ];
    if (cfg.weatherCity) args.push("--city", cfg.weatherCity);
    if (cfg.weatherQuery) args.push("--query", cfg.weatherQuery);
    // stdio 用 ignore：受限环境下带 pipe 的 spawn 会 EPERM，
    // 结果改由 python 写文件，node 读文件，两边都不依赖管道。
    // spawn 在受限环境可能同步抛 EPERM，必须 try/catch，否则未捕获异常会直接杀掉服务。
    let p;
    try {
      p = spawn(cfg.python, args, { windowsHide: true, stdio: "ignore" });
    } catch (e) {
      return resolve({ ok: false, error: String(e.message || e) });
    }
    p.on("error", (e) => resolve({ ok: false, error: String(e.message || e) }));
    p.on("close", (code) => {
      if (code !== 0) return resolve({ ok: false, error: "render exit " + code });
      try { resolve(JSON.parse(fs.readFileSync(resultPath, "utf8"))); }
      catch { resolve({ ok: true }); }
    });
  });
}

/**
 * 删除云端墨卡页面。云端对覆盖已存在页面不刷新 updatedAt，
 * 所以更新前先删，保证设备下次同步一定拿到新图。
 */
async function deleteCloudPage(page) {
  const url = CLOUD + "/open/v1/devices/" + encodeURIComponent(cfg.deviceId) + "/display/pages/" + page;
  return await fetchCloudJson(url, { method: "DELETE", headers: { "X-API-Key": cfg.apiKey } }, 20000);
}

/**
 * 把一张 PNG 推到云端指定墨卡页面。
 */
async function pushCloudImage(buf, page) {
  const fd = new FormData();
  fd.append("images", new Blob([buf], { type: "image/png" }), "weather.png");
  fd.append("pageId", String(page));
  fd.append("dither", "false");
  const url = CLOUD + "/open/v1/devices/" + encodeURIComponent(cfg.deviceId) + "/display/image";
  return await fetchCloudJson(url, { method: "POST", headers: { "X-API-Key": cfg.apiKey }, body: fd }, 30000);
}

/**
 * 渲染天气图。独立进程调用 weather-page.py，
 * 天气项目出问题（缺依赖、接口挂掉）不会影响主服务。
 * @returns {Promise<{ok:boolean, source?:string, error?:string}>}
 */
function renderWeather() {
  return new Promise((resolve) => {
    const args = [
      path.join(DIR, "weather-page.py"),
      "--output", WEATHER_PNG,
      "--lang", cfg.weatherLang || "zh",
      "--ttl", String(cfg.weatherTtlSec || 900),
    ];
    if (cfg.weatherCity) args.push("--city", cfg.weatherCity);
    if (cfg.weatherQuery) args.push("--query", cfg.weatherQuery);
    let p;
    try { p = spawn(cfg.python, args, { windowsHide: true }); }
    catch (e) { return resolve({ ok: false, error: String(e.message || e) }); }
    let out = "", err = "";
    p.stdout.on("data", (b) => (out += b.toString()));
    p.stderr.on("data", (b) => (err += b.toString()));
    p.on("error", (e) => resolve({ ok: false, error: String(e.message || e) }));
    p.on("close", (code) => {
      if (code !== 0) return resolve({ ok: false, error: (err || out).slice(0, 300) });
      try { resolve(JSON.parse(out.trim().split("\n").pop())); }
      catch { resolve({ ok: true }); }
    });
  });
}

/**
 * 把天气图推到极趣云墨卡（持久化存储）。
 * 与本地推送的区别：云端是「设备自己按同步周期去拉」，所以电脑关机后
 * 设备仍然能显示这张图——这是天气页能长期驻留的唯一可靠方式。
 * @param {string} from 触发来源，写日志用
 */
async function pushCloudWeather(from) {
  if (cfg.cloudWeatherEnabled === false) return;
  if (!cfg.apiKey || !cfg.deviceId) return;
  const page = String(cfg.cloudPageId || "2");
  try {
    const r = await renderWeather1bit();
    if (!r.ok) { log("cloud weather render failed (" + from + "):", r.error || ""); return; }
    // 云端对「覆盖已存在页面」只回成功、不刷新 updatedAt，必须删掉重建
    try { await deleteCloudPage(page); } catch {}
    await pushCloudImage(fs.readFileSync(WEATHER_1BIT_PNG), page);
    log("cloud weather pushed (" + from + ") page=" + page, r.city || "", r.temp || "");
  } catch (e) {
    log("cloud weather failed (" + from + "):", String(e.message || e));
  }
}

/**
 * 进入完成页：渲染天气图并推到设备，停留 donePageSec 秒后自动退回状态页。
 * @param {string} from 触发来源，写日志用
 */
async function showDonePage(from) {
  if (cfg.donePage !== "weather") return;
  if (choice || survey || askNotice) {
    log("done page skipped (" + from + "): 面板正忙");
    return;
  }
  if (from !== "manual" && hasOtherActiveSession("")) {
    log("done page skipped (" + from + "): 仍有活跃 Agent");
    return;
  }
  const seq = ++donePageSeq;
  clearTimeout(choiceResultRevertTimer);
  choiceResultRevertTimer = null;
  try {
    const r = await renderWeather();
    if (!r.ok) {
      log("done page render failed (" + from + "):", r.error || "");
      return;
    }
    if (seq !== donePageSeq || choice || survey || askNotice || (from !== "manual" && hasOtherActiveSession(""))) {
      if (seq === donePageSeq) donePage = null;
      return;
    }
    donePage = { at: Date.now(), source: r.source || "", error: r.error || "" };
    log("done page shown (" + from + "), source=" + (r.source || "?"));

    const cl = await ensureLinkRetry(15000);
    if (seq !== donePageSeq || choice || survey || askNotice || (from !== "manual" && hasOtherActiveSession(""))) {
      if (seq === donePageSeq) donePage = null;
      return;
    }
    if (!cl) { log("done page push skipped: no link"); if (seq === donePageSeq) donePage = null; return; }
    if (!cl.paletteCache) cl.paletteCache = await cl.palette();
    await cl.pushImage(fs.readFileSync(WEATHER_PNG), cfg.localFormat || "gray16", cl.paletteCache);
    if (seq !== donePageSeq) return;
    meta.lastPush = Date.now();
    meta.lastHash = "";
    log("done page pushed");

    // 屏保模式：天气页常驻，直到有新事件（新指令 / 提问 / 权限请求）才退出。
    // donePageSec > 0 时仍按定时退出，设为 0 表示常驻。
    clearTimeout(donePageTimer);
    donePageTimer = null;
    const sec = Number(cfg.donePageSec ?? 0);
    if (sec > 0) {
      donePageTimer = setTimeout(() => {
        donePageTimer = null;
        if (seq !== donePageSeq || !donePage) return;
        if (choice || survey || askNotice) { donePage = null; return; }
        donePage = null;
        log("done page dismissed, back to status");
        markDirty();
        pushNow(0).catch((e) => log("done page revert failed", String(e.message || e)));
      }, sec * 1000);
    } else {
      log("done page is now screensaver (常驻)");
    }
  } catch (e) {
    log("done page failed (" + from + "):", String(e.message || e));
    if (seq === donePageSeq) donePage = null;
  }
}
let timer = null; // { endAt, label, totalMin, warned, lastMin }
let currentPage = 0; // 0 Agent 总控台（自适应），1 Agent 详情页，2 费用与用量页
const PAGES = 3;
let balanceCache = null;
let costCache = null;
let agyQuotaCache = null;
let lastAgentId = "";
let statsViewOverride = ""; // "", "gemini", "deepseek"
// 设备电量：{ battery, charging, rssi, at }，由定时器轮询刷新
let batteryCache = null;
let batteryBusy = false;
let modelName = "";
let modelSettingsMtime = 0;
const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), ".claude", "settings.json");
function loadModelName() {
  try {
    const st = fs.statSync(CLAUDE_SETTINGS_PATH);
    if (st.mtimeMs === modelSettingsMtime && modelName) return;
    modelSettingsMtime = st.mtimeMs;
    const s = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, "utf8"));
    modelName = s.env?.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
      || s.env?.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
      || s.env?.ANTHROPIC_DEFAULT_OPUS_MODEL
      || s.env?.ANTHROPIC_DEFAULT_SONNET_MODEL
      || s.model
      || "";
  } catch {}
}
function refreshAgyQuota() {
  try { agyQuotaCache = readAgyQuota(); } catch {}
}
async function refreshCost() {
  try { costCache = await readCost(cfg.python); } catch {}
}
/**
 * 刷新设备电量。协议建议轮询间隔至少 30 秒，这里按 60 秒走。
 * 查询失败不清空缓存，保留上一次的有效值。
 */
async function refreshBattery() {
  if (batteryBusy) return;
  // 不要主动建链。建链会让设备进入远程管理模式，此时若没有画面推送，
  // 屏幕就停在固件自带的「远程管理」提示页上——空闲时应当让设备待在
  // 本地页（天气墨卡）。只有链路本来就在（有 Agent 在跑）时才顺手查一次。
  if (!link || link.closed) return;
  batteryBusy = true;
  try {
    const c = link;
    const st = await c.status();
    batteryCache = { ...st, at: Date.now() };
    log("battery:", st.battery + "%", st.charging ? "充电中" : "", st.rssi != null ? st.rssi + "dBm" : "");
  } catch (e) {
    log("battery query failed:", String(e.message || e));
  } finally {
    batteryBusy = false;
  }
}

async function refreshBalance() {
  try {
    const next = await readBalance(cfg);
    // 读取失败（网络抖动 / key 失效）时保留上一次的有效值，
    // 否则面板会从「¥381.20」直接掉成「未配置」，看起来像配置丢了。
    if (next && next.value == null && next.error && balanceCache && balanceCache.value != null) {
      balanceCache = { ...balanceCache, stale: true, error: next.error };
      log("balance read failed, keep last:", next.error);
      return;
    }
    balanceCache = next;
  } catch (e) { log("balance read failed", String(e.message || e)); }
}
const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
};

function dropLink(reason) {
  if (link) { try { link.close(); } catch {} link = null; log("link dropped:", reason || ""); }
}

function makeLinkHandlers() {
  return {
    onKey: (e) => handleKey(e),
    onRecordStart: () => log("record start"),
    onRecordEnd: (e) => handleRecording(e),
    onResult: (r) => log("device result", r.object === 2 ? "audio" : "image", "reason=" + r.reason),
    onTimeout: () => dropLink("heartbeat timeout"),
    onClose: (r) => dropLink("device closed " + r),
    onRaw: (p) => {
      // 只记录按键与未知类型，避免音频刷屏
      if (p.kind === 14) log("raw KEY pkt len=" + p.body.length + " body=" + p.body.toString("hex") + " conn=" + String(p.connection));
      else if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16].includes(p.kind) && !(p.kind & 0x80)) log("raw unknown kind=" + p.kind);
    },
    onMismatch: (got, want) => log("conn mismatch got=" + String(got) + " want=" + String(want)),
  };
}

async function ensureLink() {
  if (link && !link.closed) return link;
  if (linkBusy) {
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      if (link && !link.closed) return link;
      if (!linkBusy) break;
    }
    return link;
  }
  linkBusy = true;
  try {
    const ip = await resolveIp();
    const useSdk = (cfg.localEngine || "node") === "sdk";
    const c = useSdk
      ? new SdkLocalClient(ip, 32342, makeLinkHandlers(), { bridgePath: cfg.sdkBridgePath })
      : new LocalClient(ip, 32342, makeLinkHandlers(), { python: cfg.python });
    await c.connect("Claude Board");
    await c.palette();
    c.startHeartbeat();
    link = c;
    // 链路已恢复，立刻解除云端冷却：否则一次重启期的瞬时失败会让后面 5 分钟都走云端
    localCooldownUntil = 0;
    log("link connected (" + (useSdk ? "sdk" : "node") + ")", ip);
    return c;
  } catch (e) {
    log("link connect failed:", String(e.message || e));
    return null;
  } finally {
    linkBusy = false;
  }
}

/**
 * 带退避的连接重试：服务重启后设备对上一个连接有约 15 秒保活期，
 * 这期间连接会被拒（设备忙），必须等而不是一次失败就放弃。
 */
async function ensureLinkRetry(maxMs = 25000) {
  const deadline = Date.now() + maxMs;
  let c = await ensureLink();
  while (!c && Date.now() < deadline) {
    await sleep(1500);
    c = await ensureLink();
  }
  return c;
}

let pagePushTimer = null;
let pushAgainImmediate = false;

function scheduleImmediatePush(debounceMs = 150) {
  cancelDonePage("key");
  idleReleased = false;
  clearTimeout(pagePushTimer);
  pagePushTimer = setTimeout(() => {
    pagePushTimer = null;
    if (meta.pushing) {
      pushAgainImmediate = true;
      meta.lastHash = "";
      meta.dirty = true;
      return;
    }
    pushNow(0).catch((err) => log("key push failed", String(err.message || err)));
  }, debounceMs);
}

async function pushNow(minGapMs = 2400) {
  if (minGapMs > 0 && Date.now() - meta.lastPush < minGapMs) return;
  if (meta.pushing) {
    pushAgainImmediate = true;
    meta.lastHash = "";
    meta.dirty = true;
    return;
  }
  meta.lastPush = 0;
  meta.lastHash = "";
  meta.dirty = true;
  await tick();
}

function handleKey(e) {
  lastKeyAt = Date.now();
  log("key", e.key, e.action);

  // 多题问卷：上下移动光标（选项 + 导航行），确认键作答/翻页/提交
  if (survey) {
    if (e.action !== "short") return;
    const s = survey;
    const q = s.qs[s.idx];
    const nav = surveyNav(s);
    const rows = q.opts.length + nav.length;

    if (e.key === "up" || e.key === "down") {
      s.cursor = (s.cursor + (e.key === "down" ? 1 : rows - 1)) % rows;
      s.hint = "";
      s.rearm();
      log("survey cursor -> Q" + (s.idx + 1), s.cursor);
      refreshSurveyScreen();
      return;
    }

    if (e.key === "confirm") {
      // 选项行
      if (s.cursor < q.opts.length) {
        if (q.multi) {
          if (q.picks.has(s.cursor)) q.picks.delete(s.cursor);
          else q.picks.add(s.cursor);
          log("survey toggle -> Q" + (s.idx + 1), s.cursor, q.picks.has(s.cursor) ? "勾选" : "取消");
        } else {
          q.sel = s.cursor;
          log("survey select -> Q" + (s.idx + 1), q.opts[s.cursor]);
        }
        s.hint = "";
        s.rearm();
        refreshSurveyScreen();
        return;
      }

      // 导航行
      const item = nav[s.cursor - q.opts.length];
      if (item.key === "prev") {
        s.idx--;
        s.cursor = 0;
        s.hint = "";
        s.rearm();
        refreshSurveyScreen();
        return;
      }
      if (item.key === "next") {
        s.idx++;
        s.cursor = 0;
        s.hint = "";
        s.rearm();
        refreshSurveyScreen();
        return;
      }

      // 提交全部：有未作答的题就跳过去提示
      const missing = s.qs.findIndex((x) => (x.multi ? x.picks.size === 0 : x.sel === null));
      if (missing >= 0) {
        s.idx = missing;
        s.cursor = 0;
        s.hint = "第 " + (missing + 1) + " 题还没作答";
        s.rearm();
        log("survey submit blocked: Q" + (missing + 1) + " 未作答");
        refreshSurveyScreen();
        return;
      }
      const answers = s.qs.map((x) =>
        x.multi ? [...x.picks].sort((a, b) => a - b).map((i) => x.opts[i]) : x.opts[x.sel]
      );
      survey = null;
      clearTimeout(s.timer);
      log("survey submit:", JSON.stringify(answers));
      s.resolve(answers);
      return;
    }
    return;
  }

  // 有待决的选择时：上下键移动光标，确认键提交
  // 只认短按，长按确认键保留给设备侧录音
  if (choice) {
    if (e.action !== "short") return;
    const n = choice.items.length;
    if (e.key === "up" || e.key === "down") {
      // 循环移动：第一个再往上到最后一个，最后一个再往下回第一个
      choice.cursor = (choice.cursor + (e.key === "down" ? 1 : n - 1)) % n;
      log("choice cursor ->", choice.cursor, "|", choice.items[choice.cursor].label);
      refreshChoiceScreen();
      return;
    }
    if (e.key === "confirm") {
      // 多选：普通项是勾选/取消，只有最后一行「确认选择」才提交
      if (choice.multi) {
        const submitIdx = n - 1;
        if (choice.cursor === submitIdx) {
          if (!choice.checked.size) {
            log("choice multi: 未勾选任何项，忽略提交");
            refreshChoiceScreen();
            return;
          }
          const c = choice;
          choice = null;
          const picks = [...c.checked].sort((a, b) => a - b);
          log("choice confirm multi:", picks.map((i) => c.items[i].label).join(" / "));
          c.resolve(picks);
          return;
        }
        if (choice.checked.has(choice.cursor)) choice.checked.delete(choice.cursor);
        else choice.checked.add(choice.cursor);
        log("choice toggle ->", choice.cursor, choice.checked.has(choice.cursor) ? "勾选" : "取消");
        refreshChoiceScreen();
        return;
      }
      const c = choice;
      choice = null;
      log("choice confirm:", c.items[c.cursor].label);
      c.resolve(c.items[c.cursor].value);
      return;
    }
    return;
  }

  if (e.action !== "short") return;
  idleReleased = false;
  lastActiveAt = Date.now();
  const shown = getShownSessions();
  const pm = resolvePageMeta(shown);
  // 空闲时：上下键翻页（150ms 合并防抖 + 推图途中自动排队补推 + 唤醒屏保，绝不吞键）
  if (e.key === "down" || e.key === "up") {
    currentPage = (pm.page + (e.key === "down" ? 1 : pm.totalPages - 1)) % pm.totalPages;
    log("page ->", currentPage, "(" + (currentPage + 1) + "/" + pm.totalPages + ")");
    scheduleImmediatePush(150);
  } else if (e.key === "confirm") {
    if (pm.pageView === "detail" && shown.length > 1) {
      const idx = shown.findIndex((s) => s.sid === focusSid);
      const next = shown[(idx + 1) % shown.length];
      focusSid = next.sid;
      log("focus session ->", next.agentTag, next.project);
      scheduleImmediatePush(80);
      return;
    }
    if (pm.pageView === "stats") {
      // 套餐与用量页：确认键在 Gemini 套餐 <-> DeepSeek 用量之间切换并刷新数据
      const curView = statsViewOverride || (detectBillingMode(shown) === "gemini" ? "gemini" : "deepseek");
      statsViewOverride = curView === "gemini" ? "deepseek" : "gemini";
      log("stats view ->", statsViewOverride);
      refreshAgyQuota();
      Promise.all([refreshBalance(), refreshCost()]).finally(() => {
        scheduleImmediatePush(50);
      });
      return;
    }
    refreshAgyQuota();
    Promise.all([refreshBalance(), refreshCost()]).finally(() => {
      scheduleImmediatePush(50);
    });
  }
}

// ---------------- 按键选择页：上下移动 + 确认键提交 ----------------

/**
 * 组装一张选择页的状态对象（交给 render.py 的 render_choice 绘制）
 * @param {object} c 当前选择态
 * @returns {object} 渲染用 state
 */
function buildChoiceState(c) {
  const st = compose();
  st.page = 0; // 选择页固定用状态页版式，避免停在统计页时画错
  st.status = "waiting";
  st.activity = c.title;
  st.detail = "";
  st.footerRight = "上下选择  确认键确定";
  st.queuePending = panelQueue.length; // 后面还排着几个请求，渲染层用来提示
  st.choice = {
    title: c.title,
    source: sessionSourceLabel(c.sessionId),
    cursor: c.cursor,
    options: c.items.map((it) => it.label),
    multi: !!c.multi,
    checked: c.multi ? [...c.checked] : [],
  };
  return st;
}

/**
 * 连按上下键时的节流：墨水屏一次刷新 3~5 秒，120ms 内多次按键只推最终光标
 */
function refreshChoiceScreen() {
  if (choicePushTimer) return;
  choicePushTimer = setTimeout(() => {
    choicePushTimer = null;
    pushChoiceScreen().catch((e) => log("choice push failed", String(e.message || e)));
  }, 120);
}

/**
 * 渲染并推送当前选择页；推图期间再次触发时合并成「推完再来一张」
 */
async function pushChoiceScreen() {
  if (!choice) return;
  if (choicePushing) {
    choicePushAgain = true;
    return;
  }
  choicePushing = true;
  try {
    do {
      choicePushAgain = false;
      const c = choice;
      if (!c) break;
      const st = buildChoiceState(c);
      const pngBuf = await renderPng(st);
      const cl = await ensureLinkRetry();
      if (!cl) break;
      if (!cl.paletteCache) cl.paletteCache = await cl.palette();
      await cl.pushImage(pngBuf, cfg.localFormat || "gray16", cl.paletteCache);
      log("choice screen pushed cursor=" + c.cursor);
    } while (choicePushAgain && choice);
  } catch (e) {
    log("choice push failed", String(e.message || e));
  } finally {
    choicePushing = false;
  }
}

/**
 * 统一的选择流程：出画面 → 播提示音 → 等按键；确认键返回选中值，超时/被顶替返回 null
 * @param {object} opts { kind, title, items:[{label,value}], cursor, waitSec, sound }
 * @returns {Promise<any|null>}
 */
async function runChoice({ kind, title, items, cursor = 0, waitSec, sound, multi = false, sessionId = "" }) {
  clearTimeout(choiceResultRevertTimer);
  choiceResultRevertTimer = null;
  const c = {
    kind,
    title,
    items,
    cursor: Math.min(Math.max(0, cursor), items.length - 1),
    multi,
    checked: new Set(),
    sessionId,
    resolve: null,
    timer: null,
  };
  choiceSeq++;
  choice = c;
  const answer = new Promise((resolve) => { c.resolve = resolve; });
  c.timer = setTimeout(() => {
    if (choice === c) choice = null;
    // 必须用 c.resolve：resolve 是 Promise 执行器的局部参数，定时器作用域里不存在
    c.resolve(null);
  }, Math.max(5, waitSec) * 1000);

  // 先出画面、再播提示音：设备同一时间只能做一件事
  await pushChoiceScreen();
  if (sound) playSound(sound).catch((e) => log("choice sound failed", String(e.message || e)));

  const value = await answer;
  clearTimeout(c.timer);
  if (choice === c) choice = null;
  log("choice " + kind + " ->", value === null || value === undefined ? "timeout" : JSON.stringify(value));
  return value;
}

// ---------------- 多题问卷：逐题作答 + 统一提交 ----------------

/**
 * 当前题底部的导航行：有上一题才显示「上一题」，最后一题显示「提交全部」
 * @param {object} s 问卷态
 * @returns {Array<{key:string,label:string}>}
 */
function surveyNav(s) {
  const out = [];
  if (s.idx > 0) out.push({ key: "prev", label: "上一题" });
  if (s.idx < s.qs.length - 1) out.push({ key: "next", label: "下一题" });
  else out.push({ key: "submit", label: "提交全部" });
  return out;
}

/** 组装问卷页的状态对象 */
function buildSurveyState(s) {
  const q = s.qs[s.idx];
  const nav = surveyNav(s);
  const st = compose();
  st.page = 0;
  st.status = "waiting";
  st.activity = q.text;
  st.detail = "";
  st.footerRight = "上下选择  确认键确定";
  st.queuePending = panelQueue.length; // 后面还排着几个请求，渲染层用来提示
  st.survey = {
    title: q.text,
    source: sessionSourceLabel(s.sessionId),
    index: s.idx + 1,
    total: s.qs.length,
    cursor: s.cursor,
    multi: q.multi,
    options: q.opts,
    checked: [...q.picks],
    sel: q.multi ? -1 : (q.sel === null ? -1 : q.sel),
    nav: nav.map((n) => n.label),
    hint: s.hint || "",
  };
  return st;
}

/** 连按上下键时合并推送 */
function refreshSurveyScreen() {
  if (surveyPushTimer) return;
  surveyPushTimer = setTimeout(() => {
    surveyPushTimer = null;
    pushSurveyScreen().catch((e) => log("survey push failed", String(e.message || e)));
  }, 120);
}

/** 渲染并推送问卷页；推图期间再按键就推完再来一张 */
async function pushSurveyScreen() {
  if (!survey) return;
  if (surveyPushing) {
    surveyPushAgain = true;
    return;
  }
  surveyPushing = true;
  try {
    do {
      surveyPushAgain = false;
      const s = survey;
      if (!s) break;
      const st = buildSurveyState(s);
      const pngBuf = await renderPng(st);
      const cl = await ensureLinkRetry();
      if (!cl) break;
      if (!cl.paletteCache) cl.paletteCache = await cl.palette();
      await cl.pushImage(pngBuf, cfg.localFormat || "gray16", cl.paletteCache);
      log("survey screen pushed Q" + (s.idx + 1) + "/" + s.qs.length + " cursor=" + s.cursor);
    } while (surveyPushAgain && survey);
  } catch (e) {
    log("survey push failed", String(e.message || e));
  } finally {
    surveyPushing = false;
  }
}

/**
 * 运行一次问卷：空闲超时按每次按键重置，整体上限 5 分钟
 * @param {Array} questions [{text, header, multi, opts}]
 * @param {number} waitSec 空闲超时秒数
 * @returns {Promise<Array|null|object>} 每题答案数组 / null=超时 / {cancelled:true}
 */
async function runSurvey(questions, waitSec, sessionId = "") {
  clearTimeout(choiceResultRevertTimer);
  choiceResultRevertTimer = null;
  const s = {
    qs: questions.map((q) => ({
      text: q.text,
      header: q.header || "",
      multi: !!q.multi,
      opts: q.opts.slice(0, 3),
      sel: null,
      picks: new Set(),
    })),
    idx: 0,
    cursor: 0,
    hint: "",
    sessionId,
    resolve: null,
    timer: null,
  };
  const idleMs = Math.max(8, waitSec) * 1000;
  const hardMs = 5 * 60 * 1000;
  const startedAt = Date.now();
  s.rearm = () => {
    clearTimeout(s.timer);
    const left = Math.min(idleMs, startedAt + hardMs - Date.now());
    if (left <= 0) {
      if (survey === s) survey = null;
      s.resolve(null);
      return;
    }
    s.timer = setTimeout(() => {
      if (survey === s) survey = null;
      s.resolve(null);
    }, left);
  };

  survey = s;
  const done = new Promise((res) => { s.resolve = res; });
  s.rearm();

  await pushSurveyScreen();
  playSound("question").catch((e) => log("survey sound failed", String(e.message || e)));

  const answers = await done;
  clearTimeout(s.timer);
  if (survey === s) survey = null;
  return answers;
}

/** 会话侧已处理时撤掉问卷 */
function cancelSurvey(reason, sid = "") {
  if (!survey) return false;
  if (survey.sessionId && survey.sessionId !== sid) return false;
  const s = survey;
  survey = null;
  clearTimeout(s.timer);
  s.resolve({ cancelled: true, reason });
  log("survey cancelled by " + reason);
  meta.lastHash = "";
  markDirty();
  return true;
}

// ---------------- 面板任务队列：权限确认 / 提问 统一串行 ----------------
// 多个会话同时弹权限或提问时，面板一次只能显示一个；排队后答完一个自动推下一个。
const panelQueue = [];
let panelBusy = false;

/**
 * 把一个需要面板交互的任务排入队列。
 * @param {string} sessionId 发起会话（用于"会话侧作答"时精确撤回自己的请求）
 * @param {Function} task 返回 Promise<结果> 的任务
 */
function enqueuePanel(sessionId, task) {
  return new Promise((resolve, reject) => {
    panelQueue.push({ sessionId: sessionId || "", task, resolve, reject });
    log("panel queue +1, 共 " + panelQueue.length + " 个待处理", sessionId ? "sid=" + sessionId : "");
    pumpPanel();
  });
}

async function pumpPanel() {
  if (panelBusy) return;
  const item = panelQueue.shift();
  if (!item) {
    permissionActive = false;
    return;
  }
  panelBusy = true;
  permissionActive = true;
  log("panel queue 开始处理, 剩余 " + panelQueue.length);
  try {
    item.resolve(await item.task());
  } catch (e) {
    log("panel task failed", String(e.message || e));
    item.reject(e);
  } finally {
    panelBusy = false;
    // 后面还有任务就继续占住界面，避免空档期被普通状态刷新插进来
    permissionActive = panelQueue.length > 0;
    if (panelQueue.length) pumpPanel();
  }
}

/** 撤掉某个会话在排队中的请求（会话侧已经自己处理了） */
function dropQueuedForSession(sid) {
  if (!sid) return false;
  let any = false;
  for (let i = panelQueue.length - 1; i >= 0; i--) {
    const it = panelQueue[i];
    if (!it.sessionId || it.sessionId !== sid) continue;
    panelQueue.splice(i, 1);
    it.resolve({ ok: false, cancelled: true, reason: "UserPromptSubmit" });
    any = true;
  }
  if (any) log("panel queue 撤销 " + sid + " 的排队请求, 剩余 " + panelQueue.length);
  return any;
}

/**
 * 取消面板上待决的选择。
 * 用户在会话里已经作答/继续发言时调用，让面板上的提问项自行消失，避免重复回答。
 * @param {string} reason 触发原因（事件名）
 * @returns {boolean} 是否确实取消了待决项
 */
function cancelChoice(reason, sid = "") {
  if (!choice) return false;
  // 只有发起该提问的会话自己发言才撤；别的会话不受影响
  if (choice.sessionId && choice.sessionId !== sid) return false;
  const c = choice;
  choice = null;
  clearTimeout(c.timer);
  c.resolve({ cancelled: true, reason });
  log("choice cancelled by " + reason);
  // 清掉指纹并让常规 tick 立刻重绘成普通状态页
  meta.lastHash = "";
  markDirty();
  return true;
}

/**
 * 作答后的收尾（提示音 + 白底回执页），必须异步执行。
 * 墨水屏刷新一次 3~4 秒，若等它推完再回包，hook 侧很容易在超时边缘丢掉已经算出来的答案。
 */
/**
 * 延迟恢复状态页。
 * 任务执行期间 permissionActive 为 true，tick() 会直接 return，
 * 所以必须等队列让出后再刷，否则取消/超时后画面会停在选项页。
 */
// ---------------- 提问提醒页（面板提问关闭时使用） ----------------

/**
 * 进入「有提问待回答」提醒页。
 * 只提醒、不参与作答：用户在 Agent 里回答完，由 UserPromptSubmit / Stop 触发退出。
 * @param {string} sessionId 发起提问的会话
 * @param {Array<{text,header,opts}>} questions 问题列表（仅用于展示）
 */
function showAskNotice(sessionId, questions) {
  clearTimeout(choiceResultRevertTimer);
  choiceResultRevertTimer = null;
  const s = sessions.get(sessionId);
  askNotice = {
    sessionId: sessionId || "",
    agentTag: (s && s.agentTag) || "",
    project: (s && s.project) || "",
    questions: questions || [],
    at: Date.now(),
  };
  // 兜底：万一没收到任何结束事件（会话被强杀等），10 分钟后自动退出
  clearTimeout(askNoticeTimer);
  askNoticeTimer = setTimeout(() => {
    if (!askNotice) return;
    log("ask notice timeout, auto dismiss");
    hideAskNotice("timeout");
  }, 10 * 60 * 1000);
  log("ask notice shown:", (questions[0] && questions[0].text) || "", "共", (questions || []).length, "题");
  markDirty();
  pushNow(0).catch((e) => log("ask notice push failed", String(e.message || e)));
}

/**
 * 退出提醒页并回到状态页。
 * @param {string} reason 退出原因，写日志用
 */
function hideAskNotice(reason = "") {
  if (!askNotice) return;
  log("ask notice dismissed:", reason || "");
  askNotice = null;
  clearTimeout(askNoticeTimer);
  askNoticeTimer = null;
  markDirty();
  pushNow(0).catch((e) => log("ask notice revert failed", String(e.message || e)));
}

function restoreStatusSoon(delay = 80) {
  setTimeout(() => { pushNow(0).catch(() => {}); }, delay);
}

function afterAnswer(title, label, sound = "ok") {
  setTimeout(() => {
    playSound(sound).catch(() => {});
    showChoiceResult(title, label).catch((e) => log("result push failed", String(e.message || e)));
  }, 0);
}

/**
 * 提交后推一张回执页，明确显示「选了什么」。
 * 不推的话屏幕会停在选项列表上，用户看不出按键是否生效。
 */
async function showChoiceResult(title, label) {
  // 等上一条推图结束，避免回执页被上一张光标页或普通推送覆盖
  for (let i = 0; i < 60 && (choicePushing || surveyPushing || meta.pushing); i++) await sleep(100);
  try {
    const st = compose();
    st.page = 0;
    st.status = "done";
    st.activity = title;
    st.detail = label;
    st.result = { title, label };
    const pngBuf = await renderPng(st);
    const cl = await ensureLinkRetry();
    if (cl) {
      if (!cl.paletteCache) cl.paletteCache = await cl.palette();
      await cl.pushImage(pngBuf, cfg.localFormat || "gray16", cl.paletteCache);
    }
    // 占住推送窗口，让回执页停留一会儿（否则普通状态刷新会立刻覆盖）
    meta.lastPush = Date.now();
    meta.lastHash = "";
    log("choice result pushed:", title, "|", label);
    // 回执页停留几秒后自动回到状态页。
    // 这里直接走本地链路，不走 pushImage 的 auto/cloud 降级：
    // 云端推送即使返回成功也可能没真正刷到设备上（实测过），不能依赖它。
    clearTimeout(choiceResultRevertTimer);
    choiceResultRevertTimer = setTimeout(async () => {
      choiceResultRevertTimer = null;
      if (choice || survey || askNotice || donePage || idleReleased || permissionActive) return;
      try {
        const st2 = compose();
        const pngBuf2 = await renderPng(st2);
        if (choice || survey || askNotice || donePage || idleReleased || permissionActive) return;
        const c2 = await ensureLinkRetry();
        if (choice || survey || askNotice || donePage || idleReleased || permissionActive) return;
        if (!c2) { log("result revert: link unavailable"); return; }
        if (!c2.paletteCache) c2.paletteCache = await c2.palette();
        await c2.pushImage(pngBuf2, cfg.localFormat || "gray16", c2.paletteCache);
        meta.lastPush = Date.now();
        meta.lastHash = "";
        log("result reverted to status page");
      } catch (e) {
        log("result revert failed", String(e.message || e));
      }
    }, 5000);
  } catch (e) {
    log("result push failed", String(e.message || e));
  }
}

// ---------------- 面板任务实现（由 /permission、/askquestion 入队执行） ----------------

/**
 * 把一次权限请求转成「总是允许」的持久化规则（PermissionRequest 的 updatedPermissions）。
 * 优先采用 Claude Code 自己给出的 permission_suggestions，它最贴合当前对话框的语义；
 * 没有建议时按工具类型兜底生成一条尽量窄的规则。
 * @param {object} body PermissionRequest 的 hook 入参
 * @returns {Array<object>} permission update entries
 */
function buildAlwaysAllow(body) {
  const tool = String(body.tool_name || "");
  const input = body.tool_input || {};
  const dest = "localSettings";
  const mk = (ruleContent) => {
    const rule = { toolName: tool };
    if (ruleContent) rule.ruleContent = ruleContent;
    return { type: "addRules", rules: [rule], behavior: "allow", destination: dest };
  };

  const sug = Array.isArray(body.permission_suggestions) ? body.permission_suggestions : [];
  const addRule = sug.find(
    (s) => s && s.type === "addRules" && s.behavior === "allow" && Array.isArray(s.rules) && s.rules.length
  );
  if (addRule) return [{ ...addRule, destination: addRule.destination || dest }];

  if (tool === "Bash") {
    // 只取命令首词做前缀规则（npm / git / node …），不把整条命令写死成一次性规则
    const first = String(input.command || "").trim().split(/\s+/)[0] || "";
    if (first && /^[A-Za-z0-9._\-\/\\:]+$/.test(first)) return [mk(first + ":*")];
    return [mk()];
  }
  if (tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const p = String(input.file_path || input.notebook_path || "").replace(/\\/g, "/");
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    if (dir) return [mk(dir + "/**")];
    return [mk()];
  }
  return [mk()];
}

/** 权限确认 / 工具放行 */
async function handlePermission(body) {
  const tool = body.tool_name || "工具";
  const summary = summarize(tool, body.tool_input);
  // AskUserQuestion 已由 PreToolUse + updatedInput 处理（见 handleAskQuestion）
  if (tool === "AskUserQuestion") {
    log("permission passthrough: AskUserQuestion");
    return { ok: false, cancelled: true };
  }
  applyEvent("PermissionRequest", body);
  markDirty();

  log("permission request:", tool, "|", summary);
  // 顺序：允许 / 总是允许 / 拒绝。默认光标停在「允许」——最常用的选项排第一，
  // 直接按确认键即可放行，不用先按一次下键。
  const result = await runChoice({
    kind: "permission",
    title: (VERB[tool] || tool) + "　" + summary,
    items: [
      { label: "允许", value: { behavior: "allow", key: "cursor" } },
      { label: "总是允许（不再询问）", value: { behavior: "allow", key: "always", always: true } },
      { label: "拒绝", value: { behavior: "deny", key: "cursor" } },
    ],
    cursor: 0,
    waitSec: Math.max(5, cfg.permissionWaitSec),
    sound: "needsYou",
    sessionId: body.session_id || "",
  });

  if (result && result.cancelled) {
    log("permission cancelled by session:", result.reason || "");
    restoreStatusSoon();
    return { ok: false, cancelled: true };
  }
  if (!result) {
    log("permission timeout", tool);
    if (!panelQueue.length) restoreStatusSoon();
    return { ok: false, timeout: true };
  }
  // 「总是允许」：把这次请求转成一条持久化的 allow 规则，由 Claude Code 写进 settings，
  // 之后同类调用不再弹确认。规则内容随 decision 一起回给 hook。
  if (result.always) {
    result.updatedPermissions = buildAlwaysAllow(body);
    log("permission always-allow:", JSON.stringify(result.updatedPermissions));
  }
  log("permission decided:", result.behavior, result.always ? "(总是允许)" : "");
  if (panelQueue.length) {
    // 后面还有请求要显示，不回执页，免得和下一条抢屏
    log("permission: 跳过回执页, 队列剩余 " + panelQueue.length);
  } else {
    const label = result.always ? "总是允许" : (result.behavior === "allow" ? "已允许" : "已拒绝");
    afterAnswer("权限确认", label, result.behavior === "allow" ? "ok" : "deny");
  }
  return { ok: true, decision: result };
}

/** 原生 AskUserQuestion 作答：单题走选择页，多题走问卷模式 */
async function handleAskQuestion(body) {
  const rawQs = Array.isArray(body.questions) ? body.questions.slice(0, 4) : [];
  if (!rawQs.length) return { ok: false, error: "缺少 questions" };
  // 开关关闭（默认）：不推面板作答页，立刻放行让 Claude Code 弹原生提问框，
  // 只保留提示音提醒用户（仅当显式开启 askNoticeOnPanel 时才额外推全屏提醒页）。
  if (cfg.askOnPanel !== true) {
    log("askquestion: 面板作答已关闭，仅播提示音由用户在 Agent 中回复");
    if (cfg.soundEnabled !== false) {
      playSound("question").catch((e) => log("askquestion sound failed", String(e.message || e)));
    }
    if (cfg.askNoticeOnPanel === true) {
      const noticeQs = rawQs
        .map((q) => ({
          text: String((q && q.question) || "").slice(0, 200),
          header: String((q && q.header) || "").slice(0, 20),
          opts: ((q && q.options) || []).slice(0, 4).map((o) => String((o && o.label) || o).slice(0, 40)),
        }))
        .filter((q) => q.text);
      if (noticeQs.length) showAskNotice(body.sessionId || body.session_id || "", noticeQs);
    }
    return { ok: false, disabled: true };
  }
  const sessionId = body.sessionId || body.session_id || "";
  const waitSec = Math.max(8, Number(cfg.askQuestionWaitSec || 60));
  const questions = rawQs
    .map((q) => ({
      text: String((q && q.question) || "").slice(0, 200),
      header: String((q && q.header) || "").slice(0, 20),
      multi: !!(q && q.multiSelect),
      opts: ((q && q.options) || []).slice(0, 3).map((o) => String((o && o.label) || o).slice(0, 40)),
    }))
    .filter((q) => q.opts.length);
  if (!questions.length) return { ok: false, error: "没有可用选项" };

  // ---- 单题：保持原有交互（多选时末尾带「确认选择」）----
  if (questions.length === 1) {
    const q = questions[0];
    const baseItems = q.opts.map((o, i) => ({ label: (i + 1) + ". " + o, value: i }));
    const items = q.multi ? [...baseItems, { label: "确认选择", value: "submit" }] : baseItems;
    log("askquestion:", q.text, "|", q.opts.length, "选项", q.multi ? "[多选]" : "[单选]");
    const result = await runChoice({
      kind: "askq", title: q.text, items, cursor: 0, waitSec, sound: "question",
      multi: q.multi, sessionId,
    });
    if (result && result.cancelled) {
      log("askquestion cancelled by session:", result.reason || "");
      restoreStatusSoon();
      return { ok: false, cancelled: true };
    }
    if (result === null || result === undefined) {
      log("askquestion timeout");
      restoreStatusSoon();
      return { ok: false, timeout: true };
    }
    const answer = q.multi ? result.map((i) => q.opts[i]).join(", ") : q.opts[result];
    log("askquestion answered:", JSON.stringify({ [q.text]: answer }));
    if (!panelQueue.length) afterAnswer("已作答", answer);
    return { ok: true, answers: { [q.text]: answer } };
  }

  // ---- 多题：问卷模式 ----
  log("askquestion survey:", questions.length, "题");
  const result = await runSurvey(questions, waitSec, sessionId);
  if (result && result.cancelled) {
    log("askquestion survey cancelled by session:", result.reason || "");
    restoreStatusSoon();
    return { ok: false, cancelled: true };
  }
  if (result === null || result === undefined) {
    log("askquestion survey timeout");
    restoreStatusSoon();
    return { ok: false, timeout: true };
  }
  const answers = {};
  questions.forEach((q, i) => {
    const a = result[i];
    answers[q.text] = Array.isArray(a) ? a.join(", ") : a;
  });
  log("askquestion answered:", JSON.stringify(answers));
  if (!panelQueue.length) {
    afterAnswer("已作答", Object.values(answers).map((v, i) => "Q" + (i + 1) + " " + v).join("；"));
  }
  return { ok: true, answers };
}

/** ask.mjs 的提问（命令行主动推问题） */
async function handleAskCli(body, options) {
  const question = String(body.question || "需要你选择").slice(0, 200);
  const waitSec = Math.max(5, Number(body.waitSec || cfg.permissionWaitSec));
  const multi = !!body.multi;
  const sessionId = body.sessionId || "";
  const baseItems = options.map((o, i) => ({ label: (i + 1) + ". " + o, value: i }));
  const items = multi ? [...baseItems, { label: "确认选择", value: "submit" }] : baseItems;

  log("ask:", question, "|", options.length, "选项", multi ? "[多选]" : "[单选]");
  const result = await runChoice({
    kind: "ask", title: question, items, cursor: 0, waitSec, sound: "question", multi, sessionId,
  });
  if (result && result.cancelled) {
    log("ask cancelled by session:", result.reason || "");
    restoreStatusSoon();
    return { ok: false, cancelled: true };
  }
  if (result === null || result === undefined) {
    log("ask timeout");
    if (!panelQueue.length) restoreStatusSoon();
    return { ok: false, timeout: true };
  }
  if (multi) {
    const picks = Array.isArray(result) ? result : [];
    if (!picks.length) {
      if (!panelQueue.length) restoreStatusSoon();
      return { ok: false, timeout: true };
    }
    const answers = picks.map((i) => options[i]);
    log("ask answered:", answers.join("、"));
    if (!panelQueue.length) afterAnswer("提问已回复", answers.join("、"));
    return { ok: true, indices: picks, answers };
  }
  const idx = result;
  if (typeof idx !== "number" || idx < 0 || idx >= options.length) {
    log("ask timeout");
    if (!panelQueue.length) restoreStatusSoon();
    return { ok: false, timeout: true };
  }
  log("ask answered:", options[idx]);
  if (!panelQueue.length) afterAnswer("提问已回复", options[idx]);
  return { ok: true, index: idx, answer: options[idx] };
}

function writeWav(file, pcmBuffer) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);          // PCM
  header.writeUInt16LE(1, 22);          // mono
  header.writeUInt32LE(16000, 24);      // sample rate
  header.writeUInt32LE(32000, 28);      // byte rate
  header.writeUInt16LE(2, 32);          // block align
  header.writeUInt16LE(16, 34);         // bits
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcmBuffer]));
}

function handleRecording(e) {
  // 官方 SDK 直接返回重排并解码好的 16kHz PCM16 Buffer
  if (e && Buffer.isBuffer(e.pcmBuf)) {
    log("record end (sdk) samples=" + (e.samples || 0) + " reason=" + e.reason);
    if (!e.pcmBuf.length) return;
    try {
      const wavPath = path.join(DIR, "cache", "last-voice.wav");
      writeWav(wavPath, e.pcmBuf);
      const secs = ((e.samples || e.pcmBuf.length / 2) / 16000).toFixed(1);
      log("voice saved", wavPath, secs + "s", Math.round(e.pcmBuf.length / 1024) + "KB");
      meta.lastVoice = { path: wavPath, secs: Number(secs), at: Date.now() };
    } catch (err) {
      log("voice save failed", String(err.message || err));
    }
    return;
  }
  const parts = [...e.frames.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  log("record end frames=" + parts.length + " reason=" + e.reason + " tail=" + e.tail);
  if (!parts.length) return;
  try {
    const dec = new Decoder({ channels: 1, sample_rate: 16000 });
    const chunks = [];
    for (const p of parts) {
      const pcm = dec.decode(p);
      chunks.push(Buffer.isBuffer(pcm) ? pcm : (pcm.buffer ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) : Buffer.from(pcm)));
    }
    let pcmBuf = Buffer.concat(chunks);
    // 最后一帧按 tail 裁掉补零
    const samples = (parts.length - 1) * 960 + (e.tail || 960);
    pcmBuf = pcmBuf.subarray(0, samples * 2);
    const wavPath = path.join(DIR, "cache", "last-voice.wav");
    writeWav(wavPath, pcmBuf);
    const secs = (samples / 16000).toFixed(1);
    log("voice saved", wavPath, secs + "s", Math.round(pcmBuf.length / 1024) + "KB");
    meta.lastVoice = { path: wavPath, secs: Number(secs), at: Date.now() };
  } catch (err) {
    log("voice decode failed", String(err.message || err));
  }
}

async function resolveIp() {
  if (cfg.deviceIp) return cfg.deviceIp;
  const found = await discoverDevices(2500);
  const usable = found.filter((d) => !d.busy);
  if (!usable.length) throw new Error("局域网内没发现 NOTE4（检查设备是否开机并连同一 Wi-Fi）");
  cfg.deviceIp = usable[0].ip;
  saveConfig();
  log("discovered device", cfg.deviceIp, usable[0].id);
  return cfg.deviceIp;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pushLocal(buf) {
  // 用带退避的建链：服务刚启动时设备对上一个连接还有约 15 秒保活期，
  // 单次 ensureLink() 必然失败，会白白降级到云端（而云端在远程模式下改不了屏）。
  const c = await ensureLinkRetry(20000);
  if (!c) throw new Error("设备未连接");
  if (!c.paletteCache) c.paletteCache = await c.palette();
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const t0 = Date.now();
    try {
      const r = await c.pushImage(buf, cfg.localFormat || "gray16", c.paletteCache);
      meta.lastTransport = "local";
      return { mode: "local", ms: Date.now() - t0, ...r };
    } catch (e) {
      lastErr = e;
      const msg = String(e.message || e);
      if (/设备忙|忙/.test(msg) && attempt < 2) { await sleep(3500); continue; }
      dropLink("push error: " + msg);
      throw e;
    }
  }
  throw lastErr;
}

/**
 * 播放提示音。
 * 音量取 cfg.soundVolume（0～100，设备协议上限），未配置时用 100。
 * @param {string} name 音效名
 * @param {number} [volume] 临时覆盖音量，不传则用配置值
 */
async function playSound(name, volume) {
  if (!cfg.soundEnabled) return;
  // 用带退避的建链：服务重启后设备对上一个连接有约 15 秒保活期，
  // 直接 ensureLink() 会失败，表现成「该响的时候没响」。
  const c = await ensureLinkRetry(12000);
  if (!c) { log("sound skipped (no link):", name); return; }
  const pcm = loadSound(name);
  const vol = clampVolume(volume !== undefined ? volume : cfg.soundVolume);
  const r = await c.playPcm(pcm, vol);
  log("sound played:", name, r.ms + "ms", "vol=" + vol);
  await sleep(r.ms + 350);
}

/**
 * 把音量夹到设备协议允许的 0～100。
 * 设备端 AUDIO_BEGIN 只接受 1 字节音量，超出范围会被拒或行为未定义。
 * @param {number} v 期望音量
 * @returns {number} 0～100 的整数
 */
function clampVolume(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 100;
  return Math.min(100, Math.max(0, n));
}

async function pushImage(buf) {
  const mode = cfg.transport || "auto";
  if (mode === "cloud") return { mode: "cloud", js: await pushCloud(buf) };
  if (mode === "local") return await pushLocal(buf);
  // auto：本地优先，仅在已配置云端凭证时才启用冷却与降级云端
  const hasCloud = !!(cfg.apiKey && cfg.deviceId);
  if (hasCloud && Date.now() < localCooldownUntil) {
    meta.lastTransport = "cloud";
    return { mode: "cloud", js: await pushCloud(buf) };
  }
  try {
    return await pushLocal(buf);
  } catch (e) {
    if (!hasCloud) throw e;
    localCooldownUntil = Date.now() + 5 * 60 * 1000;
    log("local unavailable, fallback cloud:", String(e.message || e));
    meta.lastTransport = "cloud";
    return { mode: "cloud", js: await pushCloud(buf) };
  }
}

function tickTimer() {
  if (!timer) return;
  const left = timer.endAt - Date.now();
  if (left <= 0) {
    log("timer done");
    playSound("timerDone").catch(() => {});
    timer = null;
    markDirty();
    return;
  }
  if (!timer.warned && left <= cfg.timerWarnSec * 1000) {
    timer.warned = true;
    log("timer warning, left", Math.round(left / 1000) + "s");
    playSound("timerWarning").catch(() => {});
    markDirty();
  }
  const min = Math.ceil(left / 60000);
  if (min !== timer.lastMin) { timer.lastMin = min; markDirty(); }
}

async function tick() {
  if (!meta.dirty || meta.pushing || permissionActive) return;
  // 已空闲交还设备时不再空转拉起连接（由新事件或按键重置 idleReleased）
  if (idleReleased) return;
  // 天气屏保期间不要推状态页，否则会把天气图盖掉。
  // 屏保的退出由事件驱动（见 /hook 里的 donePage 处理），不靠 tick。
  if (donePage) return;
  if (cfg.transport === "cloud" && (!cfg.apiKey || !cfg.deviceId)) return;
  if (Date.now() < meta.nextTry) return;
  // 倒计时期间按分钟刷新即可，避免频繁刷屏
  const gap = timer ? 55 : (meta.lastTransport === "local" ? (cfg.localMinPushSec ?? 20) : cfg.minPushSec);
  if (Date.now() - meta.lastPush < gap * 1000) return;

  const state = compose();
  const fp = fingerprint(state);
  if (fp === meta.lastHash) { meta.dirty = false; return; }

  meta.pushing = true;
  meta.dirty = false;
  try {
    const pngBuf = await renderPng(state);
    const r = await pushImage(pngBuf);
    meta.lastPush = Date.now();
    meta.lastHash = fp;
    meta.lastError = "";
    log("push ok", r.mode, state.status, "|", state.activity, r.ms ? "(" + r.ms + "ms)" : "");
  } catch (e) {
    meta.lastError = String(e.message || e);
    meta.nextTry = Date.now() + 45000;
    meta.dirty = true;
    log("push fail", meta.lastError);
  } finally {
    meta.pushing = false;
    if (pushAgainImmediate) {
      pushAgainImmediate = false;
      setTimeout(() => { pushNow(0).catch(() => {}); }, 30);
    }
  }
}

function markDirty() { meta.dirty = true; }

// ---------------- HTTP ----------------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * 把请求体字节解码成字符串。
 * 正常是 UTF-8；但 Windows 下某些调用方（旧脚本、GBK 控制台）会发 GBK，
 * 直接 toString("utf8") 会把中文变成一串问号。先严格 UTF-8，失败回退 GB18030。
 * @param {Buffer} buf 原始字节
 * @returns {string}
 */
function decodeBody(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(decodeBody(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}

async function apiDevices() {
  const js = await fetchCloudJson(CLOUD + "/open/v1/devices", { headers: { "X-API-Key": cfg.apiKey } }, 20000);
  return js.data || [];
}

async function setSyncInterval(minutes) {
  const url = CLOUD + "/open/v1/devices/" + encodeURIComponent(cfg.deviceId) + "/sync-interval";
  return await fetchCloudJson(url, {
    method: "PUT",
    headers: { "X-API-Key": cfg.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ syncInterval: minutes }),
  }, 20000);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  try {
    if (req.method === "GET" && u.pathname === "/health") return json(res, 200, { ok: true, uptime: process.uptime(), configured: !!(cfg.apiKey && cfg.deviceId), localEngine: cfg.localEngine || "node" });

    if (req.method === "POST" && u.pathname === "/hook") {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      const ev = u.searchParams.get("event") || body.hook_event_name || "unknown";
      const agentHint = u.searchParams.get("agent") || req.headers["x-agent"] || body.agent || "";
      // 只有用户真的在会话里发言才撤面板。
      // 注意不能用 Stop：Stop 是助手每轮回复结束时触发的，会在提问刚推出时把自己取消掉。
      const nev = normEvent(ev);
      // 有新动作就退出天气屏保（并取消待触发的天气延迟定时器），回到状态页
      if (nev === "UserPromptSubmit" || nev === "AgentThinking" || nev === "PreToolUse" || nev === "PermissionRequest" || nev === "SessionStart") {
        cancelDonePage(nev);
      }
      if (nev === "UserPromptSubmit") {
        // 按会话归属撤：A 会话提问时，在 B 会话打字不会撤掉 A 的问题
        const sid = body.session_id || "";
        dropQueuedForSession(sid);
        cancelChoice(nev, sid);
        cancelSurvey(nev, sid);
        // 提问提醒页同理：只有发起提问的那个会话回答了才退出
        if (askNotice && (!askNotice.sessionId || (sid && askNotice.sessionId === sid))) {
          hideAskNotice("UserPromptSubmit");
        }
      }
      // 一轮结束（Stop）也说明提问已经被处理掉了，提醒页该退场
      if (nev === "Stop" && askNotice) {
        const sid = body.session_id || "";
        if (askNotice && (!askNotice.sessionId || (sid && askNotice.sessionId === sid))) hideAskNotice("Stop");
      }
      if (nev === "SessionEnd" && askNotice) {
        const sid = body.session_id || "";
        if (askNotice && (!askNotice.sessionId || (sid && askNotice.sessionId === sid))) hideAskNotice("SessionEnd");
      }
      applyEvent(ev, body, agentHint);
      markDirty();
      res.writeHead(204).end();
      return;
    }

    if (req.method === "POST" && u.pathname === "/balance/calibrate") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const spent = Number(body.todaySpent ?? body.spent);
      if (!Number.isFinite(spent) || spent < 0) return json(res, 400, { ok: false, error: "todaySpent 无效" });
      await refreshBalance();
      const ledger = calibrateTodaySpent(spent, balanceCache?.value ?? null);
      if (balanceCache) balanceCache = { ...balanceCache, ledger };
      markDirty();
      return json(res, 200, { ok: true, ledger });
    }

    if (u.pathname === "/balance") {
      if (req.method === "GET") {
        await refreshBalance();
        const bc = { ...(cfg.balance || {}) };
        if (bc.apiKey) bc.apiKey = "***";
        return json(res, 200, { ok: true, balance: balanceCache, config: bc });
      }
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        if (body.balance) { cfg.balance = { ...(cfg.balance || {}), ...body.balance }; saveConfig(); invalidateBalanceCache(); }
        if (body.value !== undefined) { setManualBalance(cfg, Number(body.value), body.granted !== undefined ? Number(body.granted) : null); saveConfig(); }
        await refreshBalance();
        await refreshCost();
        markDirty();
        return json(res, 200, { ok: true, balance: balanceCache });
      }
    }

    if (u.pathname === "/page") {
      if (req.method === "GET") {
        const pm = resolvePageMeta(getShownSessions());
        return json(res, 200, { ok: true, page: pm.page, pages: pm.totalPages });
      }
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const n = Number(body.index);
        const pm = resolvePageMeta(getShownSessions());
        if (Number.isInteger(n) && n >= 0 && n < pm.totalPages) {
          cancelDonePage("api /page");
          currentPage = n;
          idleReleased = false;
          lastActiveAt = Date.now();
          await pushNow(0);
          return json(res, 200, { ok: true, page: currentPage, pages: pm.totalPages });
        }
        return json(res, 400, { ok: false, error: "index 需在 0~" + (pm.totalPages - 1) });
      }
    }

    if (u.pathname === "/timer") {
      if (req.method === "POST") {
        const body = JSON.parse((await readBody(req)) || "{}");
        const minutes = Number(body.minutes || 0);
        if (!(minutes > 0 && minutes <= 600)) return json(res, 400, { ok: false, error: "minutes 需在 1~600 之间" });
        timer = {
          endAt: Date.now() + minutes * 60000,
          label: String(body.label || "专注").slice(0, 20),
          totalMin: minutes,
          warned: false,
          lastMin: minutes,
        };
        log("timer start", minutes + "min", timer.label);
        markDirty();
        return json(res, 200, { ok: true, minutes, label: timer.label, remaining: mmss(minutes * 60000) });
      }
      if (req.method === "DELETE") {
        const had = !!timer;
        timer = null;
        markDirty();
        log("timer cancelled");
        return json(res, 200, { ok: true, cancelled: had });
      }
      if (req.method === "GET") {
        if (!timer) return json(res, 200, { ok: true, active: false });
        return json(res, 200, { ok: true, active: true, remaining: mmss(timer.endAt - Date.now()), label: timer.label, warning: timer.warned });
      }
    }

    if (req.method === "POST" && u.pathname === "/permission") {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch {}
      idleReleased = false;
      lastActiveAt = Date.now();
      const agentHint = u.searchParams.get("agent") || req.headers["x-agent"] || body.agent || "";
      if (agentHint && !body.agent) body.agent = agentHint;
      // 入队：多个会话同时要权限时排队显示，避免互相顶掉
      const out = await enqueuePanel(body.session_id || "", () => handlePermission(body));
      return json(res, 200, out);
    }

    // 原生 AskUserQuestion 的作答入口：由 PreToolUse hook 调用。
    // 入队执行：多个会话同时提问时排队显示，答完一个自动推下一个。
    if (req.method === "POST" && u.pathname === "/askquestion") {
      const body = JSON.parse((await readBody(req)) || "{}");
      idleReleased = false;
      lastActiveAt = Date.now();
      const sid = body.sessionId || body.session_id || "";
      const out = await enqueuePanel(sid, () => handleAskQuestion(body));
      return json(res, 200, out);
    }

    if (req.method === "POST" && u.pathname === "/ask") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const options = (body.options || []).slice(0, 3).map((o) => String(o).slice(0, 60));
      if (!options.length) return json(res, 400, { ok: false, error: "缺少选项" });
      // 与权限确认/原生提问共用同一个队列，避免互相顶屏
      const out = await enqueuePanel(body.sessionId || "", () => handleAskCli(body, options));
      return json(res, 200, out);
    }

    if (req.method === "GET" && u.pathname === "/state") return json(res, 200, { config: publicConfig(), state: compose(), sessions: [...sessions.values()], meta: { lastPush: meta.lastPush, lastError: meta.lastError, lastHash: meta.lastHash } });

    if (req.method === "POST" && u.pathname === "/config") {
      const body = JSON.parse((await readBody(req)) || "{}");
      for (const k of ["apiKey", "deviceId", "pageId", "minPushSec", "python", "port", "syncInterval", "idleResetMin", "transport", "deviceIp", "localFormat", "localMinPushSec", "permissionWaitSec", "askQuestionWaitSec", "doneKeepSec", "soundEnabled", "timerWarnSec", "askOnPanel", "askNoticeOnPanel", "doneSound", "soundVolume",
        "donePage", "donePageSec", "donePageDelaySec", "weatherLang", "weatherCity", "weatherQuery", "weatherTtlSec",
        "localEngine", "sdkBridgePath", "listenDeviceRequests", "idleReleaseSec", "donePageHoldSec", "cloudPageId", "cloudWeatherEnabled", "cloudWeatherIntervalMin"]) {
        if (body[k] !== undefined) cfg[k] = body[k];
      }
      saveConfig();
      meta.lastHash = "";
      markDirty();
      return json(res, 200, { ok: true, config: publicConfig() });
    }

    if (req.method === "GET" && u.pathname === "/devices") {
      const list = await apiDevices();
      if (list.length && !cfg.deviceId) { cfg.deviceId = list[0].deviceId; saveConfig(); }
      return json(res, 200, { ok: true, devices: list, selected: cfg.deviceId });
    }

    if (req.method === "POST" && u.pathname === "/sync-interval") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const minutes = Number(body.syncInterval ?? cfg.syncInterval);
      const r = await setSyncInterval(minutes);
      cfg.syncInterval = minutes; saveConfig();
      return json(res, 200, { ok: true, result: r });
    }

    if (req.method === "POST" && u.pathname === "/push") {
      for (let i = 0; i < 200 && meta.pushing; i++) await sleep(100);
      if (meta.pushing) return json(res, 409, { ok: false, error: "推送进行中，请稍后重试" });
      cancelDonePage("manual /push");
      idleReleased = false;
      lastActiveAt = Date.now();
      meta.lastHash = "";
      meta.lastPush = 0;
      meta.pushing = true;
      try {
        const state = compose();
        const pngBuf = await renderPng(state);
        const r = await pushImage(pngBuf);
        meta.lastPush = Date.now();
        meta.lastHash = fingerprint(state);
        meta.lastError = "";
        log("push ok (manual)", r.mode, state.status, "|", state.activity);
        return json(res, 200, { ok: true, result: r });
      } finally {
        meta.pushing = false;
        if (pushAgainImmediate) {
          pushAgainImmediate = false;
          setTimeout(() => { pushNow(0).catch(() => {}); }, 30);
        }
      }
    }

    // 手动把天气图推到云端墨卡（电脑关机后仍显示）
    if (req.method === "POST" && u.pathname === "/weather/cloud") {
      await pushCloudWeather("manual");
      return json(res, 200, { ok: true, page: String(cfg.cloudPageId || "2") });
    }

    // 手动查看/推送天气完成页
    if (u.pathname === "/weather") {
      if (req.method === "GET") {
        const r = await renderWeather();
        if (!r.ok) return json(res, 500, { ok: false, error: r.error });
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(WEATHER_PNG));
      }
      if (req.method === "POST") {
        await showDonePage("manual");
        return json(res, 200, { ok: !!donePage, donePage: !!donePage });
      }
    }

    if (req.method === "GET" && u.pathname === "/board.png") {
      if (!fs.existsSync(OUT_PNG)) { res.writeHead(404).end("no image"); return; }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(OUT_PNG));
    }

    if (req.method === "GET" && u.pathname === "/preview") {
      const state = compose();
      const pngBuf = await renderPng(state, { writeBoard: false });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      return res.end(pngBuf);
    }

    res.writeHead(404).end("not found");
  } catch (e) {
    log("http error", u.pathname, String(e.message || e));
    json(res, 500, { ok: false, error: String(e.message || e) });
  }
});

function removeOwnPidFile() {
  try {
    const cur = fs.readFileSync(PID_PATH, "utf8").trim();
    if (cur === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch {}
}

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") { log("port", cfg.port, "already in use, exiting"); process.exit(0); }
  log("server error", String(e.message || e));
  process.exit(1);
});
server.listen(cfg.port, "127.0.0.1", () => {
  try { fs.writeFileSync(PID_PATH, String(process.pid), "utf8"); } catch {}
  process.on("exit", removeOwnPidFile);
  process.on("SIGINT", () => { removeOwnPidFile(); process.exit(0); });
  process.on("SIGTERM", () => { removeOwnPidFile(); process.exit(0); });
  log("listening on", cfg.port, "configured=" + !!(cfg.apiKey && cfg.deviceId), "localEngine=" + (cfg.localEngine || "node"));
  // 3.7.5+ 官方 SDK 支持 UDP 32343 设备主动连接管理端
  if ((cfg.localEngine || "node") === "sdk" && cfg.listenDeviceRequests !== false) {
    startConnectionRequestListener("Claude Board", (ev) => {
      const addr = String(ev.address || "").split(":")[0] || cfg.deviceIp || "";
      const c = new SdkLocalClient(addr, 32342, makeLinkHandlers(), { bridgePath: cfg.sdkBridgePath });
      c.attachAccepted(ev.device);
      link = c;
      idleReleased = false;
      lastActiveAt = Date.now();
      localCooldownUntil = 0;
      if (addr && !cfg.deviceIp) { cfg.deviceIp = addr; saveConfig(); }
      log("link accepted from device (UDP 32343)", addr, ev.device?.id || "");
      scheduleImmediatePush(50);
    }, cfg.sdkBridgePath).then(() => {
      log("SDK connection request listener active on UDP 32343");
    }).catch((err) => {
      log("SDK listener init skipped:", String(err.message || err));
    });
  }
  loadModelName();
  refreshAgyQuota();
  refreshBalance().catch(() => {});
  refreshCost().catch(() => {});
  // 空闲释放：没有 Agent 在跑时主动放掉设备管理权。
  // 只要 PC 持有管理权（连上并保活），设备就处于「远程管理」模式，
  // 屏幕由 PC 决定——空闲时不该占着它，应该让设备回到本地页（天气墨卡）。
  setInterval(() => {
    if (!link || link.closed) return;
    // 正在推图或处于交互态时绝不半路断链
    if (meta.pushing || choicePushing || surveyPushing || permissionActive || choice || survey || askNotice) {
      lastActiveAt = Date.now();
      return;
    }
    const busy = [...sessions.values()].some((s) => s.status === "running" || s.status === "waiting");
    if (busy) { lastActiveAt = Date.now(); return; }
    // 天气屏保给一段宽限期：本地推的 16 灰阶天气比云端 1bit 好看，
    // 先让用户看到它，过了宽限期再把设备交还，避免长期占着远程模式。
    const idleSec = donePage
      ? Number(cfg.donePageHoldSec ?? 300)
      : Number(cfg.idleReleaseSec ?? 120);
    if (Date.now() - lastActiveAt > idleSec * 1000) {
      cancelDonePage("idle release");
      clearTimeout(choiceResultRevertTimer);
      choiceResultRevertTimer = null;
      idleReleased = true;
      meta.dirty = false;
      dropLink("idle release: 空闲 " + idleSec + "s，交还设备回本地页");
    }
  }, 10000).unref?.();
  setInterval(() => refreshBalance().catch(() => {}), 120000).unref?.();
  setInterval(() => refreshAgyQuota(), 60000).unref?.();
  // 电量：连上后先查一次，之后每 60 秒一次（协议建议 ≥30 秒）
  setTimeout(() => refreshBattery().catch(() => {}), 3000).unref?.();
  setInterval(() => refreshBattery().catch(() => {}), 60000).unref?.();
  setInterval(() => refreshCost().catch(() => {}), 300000).unref?.();
  // 云端天气墨卡：定期把天气图推到极趣云，电脑关机后设备仍能显示
  if (cfg.cloudWeatherEnabled !== false) {
    setTimeout(() => pushCloudWeather("启动").catch(() => {}), 20000).unref?.();
    const min = Math.max(10, Number(cfg.cloudWeatherIntervalMin ?? 60));
    setInterval(() => pushCloudWeather("定时").catch(() => {}), min * 60000).unref?.();
  }
});
setInterval(() => { tickTimer(); tick(); }, 2000);
// 有活跃会话时定时刷新耗时，避免屏幕停留在旧分钟数
setInterval(() => { if (!idleReleased && (currentPage === 0 || currentPage === 1) && sessions.size > 0) markDirty(); }, 20000);
