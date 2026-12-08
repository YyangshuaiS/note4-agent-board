// 让 Agent 通过 NOTE4 向用户提问：node ask.mjs "问题" "选项1" "选项2" ["选项3"] [--multi] [--wait 秒]
const BASE = process.env.NOTE4_BOARD || "http://127.0.0.1:8790";
const args = process.argv.slice(2);
const waitFlag = args.findIndex((a) => a === "--wait");
let waitSec;
if (waitFlag >= 0) { waitSec = Number(args[waitFlag + 1]); args.splice(waitFlag, 2); }

// 多选：面板上确认键勾选/取消，最后一行「确认选择」统一提交
const multiFlag = args.indexOf("--multi");
const multi = multiFlag >= 0;
if (multi) args.splice(multiFlag, 1);

if (args.length < 2) {
  console.error("用法: node ask.mjs \"问题\" \"选项1\" \"选项2\" [\"选项3\"] [--multi] [--wait 秒]");
  process.exit(2);
}
const [question, ...options] = args;
if (options.length > 3) {
  console.error("最多 3 个选项（设备只有上/下/确认三个键）");
  process.exit(2);
}

try {
  const res = await fetch(BASE + "/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, options, waitSec, multi }),
  });
  const js = await res.json();
  if (js.ok) {
    if (Array.isArray(js.answers)) console.log(js.answers.join("、"));
    else console.log(js.answer);
    process.exit(0);
  }
  if (js.cancelled) {
    console.error("面板提问已取消（会话侧已处理）");
    process.exit(3);
  }
  console.error(js.timeout ? "用户在设备上没有回答（超时）" : ("失败: " + (js.error || "")));
  process.exit(1);
} catch (e) {
  console.error("连不上看板服务: " + e.message);
  process.exit(1);
}
