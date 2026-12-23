// 余额与花费：支持 manual / http / command 三种来源
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(DIR, "cache", "balance.json");
const HISTORY = path.join(DIR, "cache", "balance-history.json");
const TZ = "Asia/Shanghai";

function ensureCacheDir() {
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
}

export function invalidateBalanceCache() {
  try { fs.unlinkSync(CACHE); } catch {}
}

function configFingerprint(b) {
  const parts = [
    b.source,
    b.apiUrl || "",
    b.url || "",
    b.command || "",
    JSON.stringify(b.args || []),
    b.apiKey || "",
  ];
  return crypto.createHash("sha256").update(parts.join("\0")).digest("hex");
}

function todayKey(ts = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: TZ }).format(new Date(ts));
}

function loadHistory() {
  try {
    const js = JSON.parse(fs.readFileSync(HISTORY, "utf8"));
    if (js && typeof js === "object" && js.days && typeof js.days === "object") return js;
  } catch {}
  return { lastBalance: null, lastDay: null, days: {} };
}

function saveHistory(h) {
  // 最多保留近 35 天
  const keys = Object.keys(h.days || {}).sort();
  if (keys.length > 35) {
    for (const k of keys.slice(0, keys.length - 35)) delete h.days[k];
  }
  ensureCacheDir();
  fs.writeFileSync(HISTORY, JSON.stringify(h, null, 2), "utf8");
}

/**
 * 根据官方 /user/balance 实时余额变化精确记账（误差 <= 0.01 元）。
 * 余额下降计入当日消费；余额上升视为充值/赠金，仅刷新基准不倒扣。
 */
function recordBalanceSample(totalBal, currency = "¥", accountKey = "") {
  if (totalBal == null || !Number.isFinite(totalBal)) return null;
  const day = todayKey();
  const h = loadHistory();
  if (!h.days[day]) {
    h.days[day] = { spent: 0, startBalance: totalBal, lastBalance: totalBal, currency };
  }
  const rec = h.days[day];
  rec.currency = currency;
  const switched = (h.accountKey && accountKey && h.accountKey !== accountKey)
    || (h.lastCurrency && h.lastCurrency !== currency);
  if (switched) {
    rec.lastBalance = totalBal;
    h.lastBalance = totalBal;
    h.accountKey = accountKey;
    h.lastCurrency = currency;
  } else {
    if (h.lastBalance != null && Number.isFinite(h.lastBalance)) {
      const delta = +(h.lastBalance - totalBal).toFixed(4);
      if (delta > 0 && delta < 5000) {
        rec.spent = +(Number(rec.spent || 0) + delta).toFixed(4);
      }
    }
    rec.lastBalance = totalBal;
    h.lastBalance = totalBal;
    if (accountKey) h.accountKey = accountKey;
    h.lastCurrency = currency;
  }
  h.lastDay = day;
  saveHistory(h);
  return getBalanceLedger();
}

export function calibrateTodaySpent(spent, currentBalance = null) {
  const day = todayKey();
  const h = loadHistory();
  const bal = currentBalance != null ? Number(currentBalance) : (h.lastBalance != null ? Number(h.lastBalance) : null);
  h.days[day] = {
    spent: Math.max(0, +Number(spent || 0).toFixed(4)),
    startBalance: bal != null ? +(bal + Number(spent || 0)).toFixed(4) : null,
    lastBalance: bal,
    currency: "¥",
    calibrated: true,
  };
  if (bal != null) h.lastBalance = bal;
  h.lastDay = day;
  saveHistory(h);
  return getBalanceLedger();
}

export function getBalanceLedger() {
  const h = loadHistory();
  const day = todayKey();
  const todayRec = h.days[day] || null;
  const days = Object.keys(h.days).sort().slice(-7).map((d) => ({
    date: d,
    cost: +(Number(h.days[d]?.spent || 0).toFixed(4)),
    source: "ledger",
  }));
  return {
    today: day,
    todaySpent: todayRec ? +(Number(todayRec.spent || 0).toFixed(4)) : null,
    currency: (todayRec && todayRec.currency) || "¥",
    days,
  };
}

const DEFAULTS = {
  enabled: true,
  label: "余额",
  currency: "¥",
  source: "manual",   // manual | http | command | deepseek
  value: null,        // manual 时的数值
  granted: null,      // 赠金（可选）
  updatedAt: null,
  ttlSec: 600,
  // http 来源
  url: "",
  headers: {},
  jsonValue: "",      // 例如 data.total_balance
  jsonGranted: "",
  // command 来源：执行并读取 stdout，支持纯数字或 {"value":1,"granted":0}
  command: "",
  args: [],
  // deepseek 来源：直接用 API key 查官方余额接口
  apiKey: "",
  apiUrl: "https://api.deepseek.com/user/balance",
};

function pick(obj, pathStr) {
  if (!pathStr) return undefined;
  let cur = obj;
  for (const k of String(pathStr).split(".")) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

function num(v) {
  if (v == null) return null;
  const n = Number(String(v).replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

async function fromHttp(cfg) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(cfg.url, { headers: cfg.headers || {}, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status);
    let js;
    try { js = JSON.parse(text); } catch { js = { raw: text }; }
    const value = num(pick(js, cfg.jsonValue)) ?? num(js.raw);
    const granted = num(pick(js, cfg.jsonGranted));
    return { value, granted };
  } finally { clearTimeout(to); }
}

function fromCommand(cfg) {
  return new Promise((resolve, reject) => {
    execFile(cfg.command, cfg.args || [], { timeout: 20000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).slice(0, 200)));
      const text = String(stdout).trim();
      try {
        const js = JSON.parse(text);
        resolve({ value: num(js.value ?? js.balance ?? js.total), granted: num(js.granted) });
      } catch {
        resolve({ value: num(text), granted: null });
      }
    });
  });
}

/**
 * DeepSeek 官方余额接口：GET https://api.deepseek.com/user/balance
 * 返回 { is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }
 * 优先取 CNY，没有 CNY 时取第一条。
 */
async function fromDeepSeek(b) {
  if (!b.apiKey) throw new Error("未配置 DeepSeek API Key");
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(b.apiUrl || "https://api.deepseek.com/user/balance", {
      headers: { Authorization: "Bearer " + b.apiKey, Accept: "application/json" },
      signal: ctl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = "HTTP " + res.status;
      try { msg += " " + (JSON.parse(text).error?.message || ""); } catch {}
      throw new Error(msg.trim());
    }
    const js = JSON.parse(text);
    const infos = Array.isArray(js.balance_infos) ? js.balance_infos : [];
    const info = infos.find((x) => String(x.currency).toUpperCase() === "CNY") || infos[0];
    if (!info) throw new Error("接口未返回余额");
    const cur = String(info.currency || "CNY").toUpperCase() === "USD" ? "$" : "¥";
    return {
      value: num(info.total_balance),
      granted: num(info.granted_balance),
      toppedUp: num(info.topped_up_balance),
      currency: cur,
      available: js.is_available !== false,
    };
  } finally { clearTimeout(to); }
}

export function loadBalanceConfig(cfg) {
  const b = { ...DEFAULTS, ...(cfg.balance || {}) };
  // 兼容旧的手动缓存文件
  try {
    const cached = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    if (b.source === "manual" && b.value == null && cached.value != null) {
      b.value = cached.value; b.granted = cached.granted ?? null; b.updatedAt = cached.updatedAt;
    }
  } catch {}
  return b;
}

export function setManualBalance(cfg, value, granted) {
  cfg.balance = { ...(cfg.balance || {}), source: "manual", value, granted: granted ?? null, updatedAt: Date.now() };
  ensureCacheDir();
  fs.writeFileSync(CACHE, JSON.stringify({ value, granted: granted ?? null, updatedAt: Date.now() }), "utf8");
  return cfg.balance;
}

export async function readBalance(cfg) {
  const b = loadBalanceConfig(cfg);
  if (!b.enabled) return null;
  if (b.source === "manual") {
    return { label: b.label, currency: b.currency, value: num(b.value), granted: num(b.granted), at: b.updatedAt, stale: false };
  }
  const fp = configFingerprint(b);
  // 缓存（默认最多 120 秒，确保余额差值记账足够实时）
  const ttl = Math.min(Number(b.ttlSec || 120), 120);
  try {
    const c = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    if (c.at && c.configKey === fp && Date.now() - c.at < ttl * 1000) {
      return {
        label: b.label,
        currency: c.currency || b.currency,
        value: c.value,
        granted: c.granted,
        toppedUp: c.toppedUp ?? null,
        at: c.at,
        ledger: getBalanceLedger(),
        stale: false,
      };
    }
  } catch {}
  try {
    const r = b.source === "http" ? await fromHttp(b)
      : b.source === "deepseek" ? await fromDeepSeek(b)
      : await fromCommand(b);
    const currency = r.currency || b.currency;
    const ledger = b.source === "deepseek" ? recordBalanceSample(r.value, currency, fp) : null;
    const out = { value: r.value, granted: r.granted, toppedUp: r.toppedUp ?? null, currency, at: Date.now(), configKey: fp };
    ensureCacheDir();
    fs.writeFileSync(CACHE, JSON.stringify(out), "utf8");
    return { label: b.label, currency, value: r.value, granted: r.granted, toppedUp: r.toppedUp ?? null, at: out.at, ledger, stale: false };
  } catch (e) {
    return { label: b.label, currency: b.currency, value: null, granted: null, at: null, ledger: getBalanceLedger(), error: String(e.message || e), stale: true };
  }
}
