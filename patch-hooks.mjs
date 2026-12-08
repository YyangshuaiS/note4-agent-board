import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const HOOK = path.join(DIR, "hook.mjs");
const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "PermissionRequest", "Stop", "SessionEnd"];
const MARK = "hook.mjs";

const raw = fs.readFileSync(SETTINGS, "utf8");
const cfg = JSON.parse(raw);
const backup = SETTINGS + ".note4-backup-" + new Date().toISOString().replace(/[:.]/g, "-");
fs.writeFileSync(backup, raw, "utf8");

cfg.hooks = cfg.hooks || {};
let added = 0;
for (const ev of EVENTS) {
  cfg.hooks[ev] = cfg.hooks[ev] || [];
  const before = cfg.hooks[ev].length;
  cfg.hooks[ev] = cfg.hooks[ev].filter((g) =>
    !(g.hooks || []).some((h) => String(h.command || "").includes(MARK))
  );
  cfg.hooks[ev].push({
    matcher: "",
    hooks: [{ type: "command", command: process.execPath, args: [HOOK, ev], timeout: ev === "PermissionRequest" ? 75 : (ev === "PreToolUse" ? 330 : 10) }],
  });
  if (before !== cfg.hooks[ev].length - 1) added++;
}
fs.writeFileSync(SETTINGS, JSON.stringify(cfg, null, 2), "utf8");
console.log("backup:", backup);
console.log("added hook groups:", added);
console.log("events now:", Object.keys(cfg.hooks).join(", "));
