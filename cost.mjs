// 今日花费与用量：从 cc-switch 数据库按来源/模型精准读取（失败则返回 null）
import { execFile } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DB = path.join(os.homedir(), ".cc-switch", "cc-switch.db");
const SCRIPT = path.join(DIR, "scripts", "cost.py");

export function readCost(python) {
  return new Promise((resolve) => {
    if (!fs.existsSync(DB)) return resolve(null);
    execFile(python, [SCRIPT, DB], { timeout: 15000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const js = JSON.parse(String(stdout).trim());
        if (!js.ok) return resolve(null);
        resolve({
          value: js.cost,
          currency: js.currency || "¥",
          requests: js.requests,
          inputTokens: js.inputTokens,
          outputTokens: js.outputTokens,
          weekCost: js.weekCost,
          weekRequests: js.weekRequests,
          days: js.days || [],
          deepseek: js.deepseek || null,
          claude: js.claude || null,
          agy: js.agy || null,
        });
      } catch { resolve(null); }
    });
  });
}
