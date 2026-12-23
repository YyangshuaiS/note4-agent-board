// 把天气图推到极趣云墨卡（持久化），电脑关机后设备仍能显示。
// 用法：
//   node weather-cloud.mjs                 # 渲染并推到 config.json 里的 cloudPageId
//   node weather-cloud.mjs --page 3        # 指定页面
//   node weather-cloud.mjs --dry           # 只渲染不推送
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CLOUD = "https://cloud.zectrix.com";
const CACHE = path.join(DIR, "cache");
const OUT = path.join(CACHE, "weather-cloud.png");

let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8"));
} catch {}
const py = cfg.python || "python";
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf("--" + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const pageId = String(arg("page", cfg.cloudPageId || "3"));
const dry = argv.includes("--dry");
// 已有图片时跳过渲染（沙箱里 spawn 会被拦，也方便复用缓存图）
const imagePath = arg("image", "");

function renderWeather() {
  fs.mkdirSync(CACHE, { recursive: true });
  return new Promise((resolve, reject) => {
    const args = [
      path.join(DIR, "weather-1bit.py"),
      "--output", OUT,
      "--lang", cfg.weatherLang || "zh",
      "--ttl", String(cfg.weatherTtlSec || 900),
    ];
    if (cfg.weatherCity) args.push("--city", cfg.weatherCity);
    if (cfg.weatherQuery) args.push("--query", cfg.weatherQuery);
    let p;
    try {
      p = spawn(py, args, { windowsHide: true });
    } catch (e) {
      return reject(new Error("spawn render failed: " + (e.message || e)));
    }
    let settled = false;
    let out = "", err = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.kill(); } catch {}
      reject(new Error("render timeout (60s)"));
    }, 60000);
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    p.stdout.on("data", (b) => (out += b.toString()));
    p.stderr.on("data", (b) => (err += b.toString()));
    p.on("error", (e) => done(reject, e));
    p.on("close", (code) => {
      if (code !== 0) return done(reject, new Error("render exit " + code + " " + (err || out).slice(0, 300)));
      try { done(resolve, JSON.parse(out.trim().split("\n").pop())); }
      catch { done(resolve, { ok: true }); }
    });
  });
}

const deviceUrl = (suffix) => CLOUD + "/open/v1/devices/" + encodeURIComponent(cfg.deviceId) + suffix;

/**
 * 删除指定页面。
 * 云端 API 对「覆盖已存在页面」只返回成功、不刷新 updatedAt，
 * 所以每次更新都先删再推，保证设备下次同步一定拿到新图。
 */
async function deletePage(page) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(deviceUrl("/display/pages/" + page), {
      method: "DELETE",
      headers: { "X-API-Key": cfg.apiKey },
      signal: ctl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error("删除页面 HTTP " + res.status + " " + text.slice(0, 200));
    let js;
    try {
      js = JSON.parse(text);
    } catch {
      throw new Error("删除页面非 JSON 响应 HTTP " + res.status + " " + text.slice(0, 200));
    }
    if (js.code !== 0) throw new Error("删除页面 code=" + js.code + " " + (js.msg || ""));
    return js;
  } finally { clearTimeout(to); }
}

async function pushCloud(buf, page) {
  if (!cfg.apiKey) throw new Error("未配置 apiKey");
  if (!cfg.deviceId) throw new Error("未配置 deviceId");
  const fd = new FormData();
  fd.append("images", new Blob([buf], { type: "image/png" }), "weather.png");
  fd.append("pageId", page);
  // 天气图已经是纯黑白，关掉抖动避免二次处理
  fd.append("dither", "false");
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 30000);
  try {
    const res = await fetch(deviceUrl("/display/image"), { method: "POST", headers: { "X-API-Key": cfg.apiKey }, body: fd, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status + " " + text.slice(0, 200));
    let js;
    try {
      js = JSON.parse(text);
    } catch {
      throw new Error("推送非 JSON 响应 HTTP " + res.status + " " + text.slice(0, 200));
    }
    if (js.code !== 0) throw new Error("code=" + js.code + " " + (js.msg || text.slice(0, 120)));
    return js;
  } finally { clearTimeout(to); }
}

let target = imagePath;
if (!target) {
  const r = await renderWeather();
  if (!r.ok) {
    console.error("渲染失败:", r.error || "");
    process.exit(1);
  }
  console.log("渲染完成:", r.city || "", r.temp || "", r.condition || "");
  target = OUT;
} else {
  console.log("使用已有图片:", target);
}
if (dry) {
  console.log("dry 模式，不推送。图片:", target);
  process.exit(0);
}
// 先删后推：云端对覆盖已存在页面不刷新 updatedAt，删掉重建才能保证设备拿到新图
try {
  await deletePage(pageId);
  console.log("已删除旧 pageId=" + pageId);
} catch (e) {
  // 页面本来就不存在时删除会报错，忽略
  console.log("删除旧页面跳过:", String(e.message || e).slice(0, 120));
}
const js = await pushCloud(fs.readFileSync(target), pageId);
console.log("已推到云端 pageId=" + pageId, JSON.stringify(js.data || js));
