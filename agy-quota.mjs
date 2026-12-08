// 读取本机 AntigravityContextMeter 缓存的 Gemini 套餐实时配额（只读非敏感字段）
import fs from "node:fs";
import path from "node:path";

import os from "node:os";

const DEFAULT_PATH = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "AntigravityContextMeter",
  "accounts_v1.json"
);

function pickBucket(pool, winKey) {
  const buckets = Array.isArray(pool?.buckets) ? pool.buckets : [];
  const b = buckets.find((x) => String(x?.windowKey || "").toLowerCase() === winKey || String(x?.windowShort || "").toLowerCase() === winKey);
  if (!b) return null;
  const frac = typeof b.remainingFraction === "number" ? b.remainingFraction : null;
  const pct = frac != null ? Math.max(0, Math.min(100, Math.round(frac * 100))) : null;
  return {
    window: b.windowShort || winKey,
    label: b.windowLabel || winKey,
    percent: pct,
    percentText: b.percentText || (pct != null ? pct + "%" : "--"),
    countdown: b.countdownText || "",
    resetTime: b.resetTimeText || "",
    exhausted: !!b.isExhausted,
  };
}

export function readAgyQuota(filePath = DEFAULT_PATH) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const accts = raw?.accounts;
    if (!accts || typeof accts !== "object") return null;
    const active = (raw.activeAccountEmail && accts[raw.activeAccountEmail]) || Object.values(accts)[0];
    const qs = active?.quotaSnapshot;
    if (!qs) return null;
    const pools = Array.isArray(qs.pools) ? qs.pools : [];
    const gemPool = pools.find((p) => p?.poolKey === "shared_gemini_main") || pools[0];
    const thirdPool = pools.find((p) => p?.poolKey === "shared_3p_pool");
    return {
      plan: qs.planTierName || active.tierName || "Google AI",
      syncState: qs.syncState || "",
      fetchedAt: qs.fetchedAtMs || active.lastQuotaUpdatedAtMs || Date.now(),
      gemini: {
        h5: pickBucket(gemPool, "5h"),
        d7: pickBucket(gemPool, "weekly") || pickBucket(gemPool, "7d"),
      },
      thirdParty: thirdPool ? {
        h5: pickBucket(thirdPool, "5h"),
        d7: pickBucket(thirdPool, "weekly") || pickBucket(thirdPool, "7d"),
      } : null,
    };
  } catch {
    return null;
  }
}
