// Claude Code hook 入口：把事件转发给本机 note4-board 服务，永远快速退出、永不阻塞。
import http from "node:http";
import { readFileSync, appendFileSync, statSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(DIR, "hook.log");
let port = 8790;
try { port = JSON.parse(readFileSync(path.join(DIR, "config.json"), "utf8")).port || 8790; } catch {}

function log(msg) {
  try {
    const st = statSync(LOG);
    if (st.size > 1024 * 1024) renameSync(LOG, LOG + ".1");
  } catch {}
  try { appendFileSync(LOG, new Date().toISOString() + "  " + msg + "\n"); } catch {}
}

const ev = process.argv[2] || "";
const chunks = [];
let done = false;
let sent = false;
let fallbackTimer = null;

function finish(code = 0, note = "") {
  if (done) return;
  done = true;
  if (note) log("exit " + code + " " + note);
  process.exit(code);
}

function sendPermission(raw) {
  // 等待用户在设备上按键；服务端最多等 permissionWaitSec 秒
  const req = http.request(
    { host: "127.0.0.1", port, path: "/permission?agent=claude-code", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) }, timeout: 75000 },
    (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          const js = JSON.parse(data);
          if (js && js.ok && js.decision && js.decision.behavior) {
            const out = {
              hookSpecificOutput: {
                hookEventName: "PermissionRequest",
                decision: { behavior: js.decision.behavior },
              },
            };
            if (js.decision.behavior === "deny") {
              out.hookSpecificOutput.decision.message = "用户在 NOTE4 状态板上拒绝了这次调用";
              out.hookSpecificOutput.decision.interrupt = false;
            }
            // 「总是允许」：把服务端生成的 allow 规则交给 Claude Code 持久化，
            // 之后同类调用不再弹确认框。
            if (Array.isArray(js.decision.updatedPermissions) && js.decision.updatedPermissions.length) {
              out.hookSpecificOutput.decision.updatedPermissions = js.decision.updatedPermissions;
            }
            process.stdout.write(JSON.stringify(out));
            log("permission -> " + js.decision.behavior + (js.decision.always ? " [总是允许]" : "") + " (" + (js.decision.key || "") + ")");
          } else {
            log("permission -> no decision (" + (js && js.timeout ? "timeout" : "none") + ")");
          }
        } catch (e) { log("permission parse fail " + e.message); }
        finish(0);
      });
    }
  );
  req.on("error", (e) => finish(0, "perm conn " + e.code));
  req.on("timeout", () => { req.destroy(); finish(0, "perm timeout"); });
  req.end(raw);
}

/**
 * PreToolUse(AskUserQuestion)：把问题推到设备收集答案，
 * 再用官方机制 permissionDecision=allow + updatedInput.answers 把答案交回会话。
 * 没作答就不输出决策，Claude Code 会回落到原生提问框。
 */
function sendAskQuestion(toolBody) {
  const input = toolBody.tool_input || {};
  // 带上 session_id 与 agent：面板按会话归属排队/撤回，多 Agent 并行时清晰标识来源
  const payload = JSON.stringify({ ...input, sessionId: toolBody.session_id || "", agent: "claude-code" });
  const req = http.request(
    { host: "127.0.0.1", port, path: "/askquestion?agent=claude-code", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }, timeout: 330000 },
    (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          const js = JSON.parse(data);
          if (js && js.ok && js.answers) {
            // updatedInput 必须整份回传原入参，再补 answers
            const out = {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                permissionDecisionReason: "已在 NOTE4 状态板作答",
                updatedInput: { ...input, answers: js.answers },
              },
            };
            process.stdout.write(JSON.stringify(out));
            log("askquestion -> " + JSON.stringify(js.answers));
          } else if (js && js.disabled) {
            // 面板提问开关关闭：不输出决策，Claude Code 直接弹原生提问框
            log("askquestion -> 面板提问已关闭，走原生提问框");
          } else {
            // 不输出决策 → Claude Code 回落到原生提问框
            log("askquestion -> no answer (" + (js && js.timeout ? "timeout" : "none") + ")");
          }
        } catch (e) { log("askquestion parse fail " + e.message); }
        finish(0);
      });
    }
  );
  req.on("error", (e) => finish(0, "askq conn " + e.code));
  req.on("timeout", () => { req.destroy(); finish(0, "askq timeout"); });
  req.end(payload);
}

/**
 * 把 stdin 字节解码成字符串。
 * Claude Code 正常发 UTF-8，但 Windows 下某些中转/包装层会按 GBK 输出，
 * 直接 toString("utf8") 会把中文变成一串问号。这里先严格按 UTF-8 解，
 * 解不开再回退 GBK（GB18030 是 GBK 的超集，一并覆盖）。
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

function send() {
  if (sent) return;
  sent = true;
  if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
  const raw = decodeBody(Buffer.concat(chunks));
  let body = {};
  try { body = JSON.parse(raw || "{}"); } catch {}
  const event = ev || body.hook_event_name || "unknown";
  log("event=" + event + " argv=" + JSON.stringify(process.argv.slice(2)) + " stdin=" + raw.length + "B");

  if (event === "PermissionRequest") return sendPermission(raw);
  if (event === "PreToolUse" && body.tool_name === "AskUserQuestion") return sendAskQuestion(body);

  const req = http.request(
    { host: "127.0.0.1", port, path: "/hook?event=" + encodeURIComponent(event) + "&agent=claude-code", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(raw) }, timeout: 800 },
    (res) => { res.on("data", () => {}); res.on("end", () => finish(0, "ok " + res.statusCode)); }
  );
  req.on("error", (e) => finish(0, "conn " + e.code));
  req.on("timeout", () => { req.destroy(); finish(0, "timeout"); });
  req.end(raw);
  setTimeout(() => finish(0, "deadline"), 900).unref();
}

process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", send);
process.stdin.on("error", (e) => { log("stdin error " + e.message); send(); });
process.stdin.resume();
// PermissionRequest / PreToolUse 必须等 stdin 完整（Claude Code 会关闭），其余事件 400ms 兜底即可
if (ev !== "PermissionRequest" && ev !== "PreToolUse") {
  fallbackTimer = setTimeout(send, 400);
  fallbackTimer.unref();
}
