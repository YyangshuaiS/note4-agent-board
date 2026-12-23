// 配置 NOTE4 看板：绑定 API Key、发现设备、设置同步周期、推送测试图
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
let port = 8790;
try {
  port = JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).port || 8790;
} catch {}
const BASE = `http://127.0.0.1:${port}`;

async function call(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try { return { status: res.status, json: JSON.parse(text) }; } catch { return { status: res.status, text }; }
}

const args = process.argv.slice(2);
const key = args.find((a) => a.startsWith("zt_"));

const health = await call("GET", "/health");
if (!health.json || !health.json.ok) {
  console.error("看板服务没在运行。先执行：node server.mjs");
  process.exit(1);
}

if (key) {
  const r = await call("POST", "/config", { apiKey: key });
  console.log("API Key 已保存");
}

console.log("--- 查询设备 ---");
const dev = await call("GET", "/devices");
if (dev.status !== 200) {
  console.error("查询设备失败：", JSON.stringify(dev.json || dev.text));
  process.exit(1);
}
console.log("设备列表：", JSON.stringify(dev.json.devices, null, 2));
if (!dev.json.selected) {
  console.error("没有可用设备，请先在 NOTE4 上完成配网并绑定账号。");
  process.exit(1);
}
console.log("已选设备：", dev.json.selected);

console.log("--- 设置同步周期为 10 分钟 ---");
const si = await call("POST", "/sync-interval", { syncInterval: 10 });
console.log(JSON.stringify(si.json));

console.log("--- 推送测试图 ---");
const push = await call("POST", "/push");
console.log(JSON.stringify(push.json));
