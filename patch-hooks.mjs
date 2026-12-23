import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const HOOK = path.join(DIR, "hook.mjs");
const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "PermissionRequest", "Stop", "SessionEnd"];
const MARK = "hook.mjs";

let cfg = {};
let backup = null;
fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
if (fs.existsSync(SETTINGS)) {
  const raw = fs.readFileSync(SETTINGS, "utf8");
  cfg = JSON.parse(raw);
  backup = SETTINGS + ".note4-backup-" + new Date().toISOString().replace(/[:.]/g, "-");
  fs.writeFileSync(backup, raw, "utf8");
}

cfg.hooks = cfg.hooks || {};
let added = 0;
let updated = 0;
for (const ev of EVENTS) {
  cfg.hooks[ev] = cfg.hooks[ev] || [];
  const before = cfg.hooks[ev].length;
  cfg.hooks[ev] = cfg.hooks[ev].filter((g) =>
    !(g.hooks || []).some((h) => String(h.command || "").includes(MARK) || (Array.isArray(h.args) && h.args.some((a) => String(a || "").includes(MARK))))
  );
  const afterFilter = cfg.hooks[ev].length;
  cfg.hooks[ev].push({
    matcher: "",
    hooks: [{ type: "command", command: `"${process.execPath}" "${HOOK}" ${ev}`, timeout: ev === "PermissionRequest" ? 75 : (ev === "PreToolUse" ? 330 : 10) }],
  });
  if (afterFilter === before) added++;
  else updated++;
}
fs.writeFileSync(SETTINGS, JSON.stringify(cfg, null, 2), "utf8");
if (backup) console.log("backup:", backup);
console.log("added hook groups:", added, "updated hook groups:", updated);
console.log("events now:", Object.keys(cfg.hooks).join(", "));
