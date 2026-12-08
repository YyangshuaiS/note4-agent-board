// Antigravity hook 入口：将 Antigravity 事件映射为 note4-board 格式并转发，永远快速退出、永不阻塞。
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
  try { appendFileSync(LOG, new Date().toISOString() + "  [agy] " + msg + "\n"); } catch {}
}

const evArg = process.argv[2] || "";
const chunks = [];
let done = false;

function finish(code = 0, note = "") {
  if (done) return;
  done = true;
  if (note) log("exit " + code + " " + note);
  process.exit(code);
}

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

function isOutsideWorkspace(filePath, workspacePaths) {
  if (!filePath || !Array.isArray(workspacePaths) || !workspacePaths.length) return false;
  const norm = (p) => String(p).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  const fp = norm(filePath);
  return !workspacePaths.some((w) => {
    const wp = norm(w);
    return wp && (fp === wp || fp.startsWith(wp + "/"));
  });
}

function detectApprovalHint(toolCall, workspacePaths) {
  const name = toolCall?.name || "";
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
  if (name === "ask_question") return "question";
  if (name === "run_command" && args.BypassSandbox === true) return "permission";
  if ((name === "write_file" || name === "edit_file") && isOutsideWorkspace(args.Path, workspacePaths)) {
    return "permission";
  }
  return "";
}

function mapTool(toolCall) {
  const name = toolCall?.name || "";
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
  switch (name) {
    case "run_command":
      return { tool_name: "Bash", tool_input: { command: args.CommandLine || "" } };
    case "read_file":
      return { tool_name: "Read", tool_input: { file_path: args.Path || "" } };
    case "edit_file":
      return { tool_name: "Edit", tool_input: { file_path: args.Path || "" } };
    case "write_file":
      return { tool_name: "Write", tool_input: { file_path: args.Path || "" } };
    case "search_web":
      return { tool_name: "WebSearch", tool_input: { query: args.query || "" } };
    case "ask_question":
      return { tool_name: "AskUserQuestion", tool_input: args };
    case "invoke_subagent":
      return { tool_name: "Task", tool_input: { description: args.Role || args.TypeName || "" } };
    default:
      return { tool_name: name, tool_input: args };
  }
}

const EVENT_MAP = {
  SessionStart: "SessionStart",
  // PreInvocation 在每轮工具调用前都会触发，不再无条件覆盖为 UserPromptSubmit，
  // 交给服务端按 prompt 去重，避免把「读取文件/执行命令」刷回「收到新指令」
  PreInvocation: "AgentThinking",
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  Stop: "Stop",
};

function send() {
  const raw = decodeBody(Buffer.concat(chunks));
  let body = {};
  try { body = JSON.parse(raw || "{}"); } catch {}
  const agyEvent = evArg || body.hookEventName || "unknown";
  const mappedEvent = EVENT_MAP[agyEvent] || agyEvent;

  const cwd = body.cwd || (Array.isArray(body.workspacePaths) && body.workspacePaths[0]) || "";
  const mappedBody = {
    agent: "antigravity",
    session_id: body.conversationId || "unknown",
    cwd,
  };

  if (mappedEvent === "UserPromptSubmit" || mappedEvent === "AgentThinking") {
    mappedBody.prompt = body.lastUserInput || "";
  } else if (mappedEvent === "PreToolUse" || mappedEvent === "PostToolUse") {
    const { tool_name, tool_input } = mapTool(body.toolCall);
    mappedBody.tool_name = tool_name;
    mappedBody.tool_input = tool_input;
    if (mappedEvent === "PreToolUse") {
      const hint = detectApprovalHint(body.toolCall, body.workspacePaths);
      if (hint) mappedBody.mayNeedApproval = hint;
    }
  }

  const outRaw = JSON.stringify(mappedBody);
  log("event=" + agyEvent + "->" + mappedEvent + " stdin=" + raw.length + "B");

  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: "/hook?event=" + encodeURIComponent(mappedEvent) + "&agent=antigravity",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(outRaw) },
      timeout: 800,
    },
    (res) => { res.on("data", () => {}); res.on("end", () => finish(0, "ok " + res.statusCode)); }
  );
  req.on("error", (e) => finish(0, "conn " + e.code));
  req.on("timeout", () => { req.destroy(); finish(0, "timeout"); });
  req.end(outRaw);
  setTimeout(() => finish(0, "deadline"), 900).unref();
}

process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", send);
process.stdin.on("error", (e) => { log("stdin error " + e.message); send(); });
process.stdin.resume();
setTimeout(send, 400).unref();
