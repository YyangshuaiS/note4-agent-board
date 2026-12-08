# -*- coding: utf-8 -*-
"""从 cc-switch 本地数据库按来源/模型精准统计花费与用量（含近 7 日明细）。

修复点：
1. 严格区分 DeepSeek（Claude Code）与 AGY（Antigravity/Gemini），不再混算。
2. 当 proxy_request_logs 中 total_cost_usd 为 0（常见于带日期后缀的 deepseek-v4-1-flash-261017）时，
   自动归一化模型名并从 model-pricing.json 查单价补算真实费用。
3. 明确区分币种：DeepSeek 折算为人民币（CNY，默认汇率 7.2），其余保留 USD。
"""
import sqlite3
import json
import sys
import os
import re
import datetime

from pathlib import Path

DB_DEFAULT = str(Path.home() / ".cc-switch" / "cc-switch.db")
PRICING_PATH = str(Path.home() / ".cc-switch" / "model-pricing.json")
USD_TO_CNY = 7.2

# DeepSeek 兜底单价（USD / 1M tokens，与 model-pricing.json 一致）
FALLBACK_PRICING = {
    "deepseek-v4.1-flash": (0.15, 0.60, 0.003, 0.0),
    "deepseek-flash": (0.15, 0.60, 0.003, 0.0),
    "deepseek-v4-pro": (0.66, 1.98, 0.022, 0.0),
    "deepseek-chat": (0.27, 1.10, 0.07, 0.0),
    "deepseek-reasoner": (0.55, 2.19, 0.14, 0.0),
}


def norm_model_key(m):
    s = str(m or "").strip().lower()
    if "/" in s:
        s = s.split("/")[-1]
    # 去掉末尾 6~8 位日期后缀，如 -261017 / -20250514
    s = re.sub(r"-\d{6,8}$", "", s)
    # 统一 v4-1 -> v4.1，3-5 -> 3.5 等版本号写法
    s = re.sub(r"(\d)-(\d)", r"\1.\2", s)
    return s


def load_pricing():
    table = dict(FALLBACK_PRICING)
    try:
        if os.path.exists(PRICING_PATH):
            data = json.load(open(PRICING_PATH, "r", encoding="utf-8"))
            for item in data.get("models") or []:
                mid = norm_model_key(item.get("modelId"))
                if not mid:
                    continue
                table[mid] = (
                    float(item.get("inputCostPerMillion") or 0),
                    float(item.get("outputCostPerMillion") or 0),
                    float(item.get("cacheReadCostPerMillion") or 0),
                    float(item.get("cacheCreationCostPerMillion") or 0),
                )
    except Exception:
        pass
    return table


def calc_row_usd(model, tin, tout, tcr, tcc, recorded_usd, pricing):
    if recorded_usd and recorded_usd > 0:
        return recorded_usd
    if (tin + tout + tcr + tcc) <= 0:
        return 0.0
    key = norm_model_key(model)
    rates = pricing.get(key)
    if not rates:
        # 前缀/包含兜底匹配
        for k, v in pricing.items():
            if k in key or key in k:
                rates = v
                break
    if not rates:
        return 0.0
    in_r, out_r, cr_r, cc_r = rates
    return (tin * in_r + tout * out_r + tcr * cr_r + tcc * cc_r) / 1_000_000.0


def build_bucket(rows, today, currency, rate_mul):
    by_day = {}
    t_cost = 0.0
    t_req = 0
    t_in = 0
    t_out = 0
    t_cr = 0
    for d, req, tin, tout, tcr, usd in rows:
        cost = usd * rate_mul
        rec = by_day.setdefault(d, {"date": d, "cost": 0.0, "requests": 0, "inputTokens": 0, "outputTokens": 0})
        rec["cost"] += cost
        rec["requests"] += req
        rec["inputTokens"] += tin
        rec["outputTokens"] += tout
        if d == today:
            t_cost += cost
            t_req += req
            t_in += tin
            t_out += tout
            t_cr += tcr

    days = []
    for d in sorted(by_day.keys()):
        r = by_day[d]
        days.append({
            "date": d,
            "cost": round(r["cost"], 4),
            "requests": r["requests"],
        })
    return {
        "value": round(t_cost, 4),
        "currency": currency,
        "requests": t_req,
        "inputTokens": t_in,
        "outputTokens": t_out,
        "cacheReadTokens": t_cr,
        "weekCost": round(sum(x["cost"] for x in days), 4),
        "weekRequests": sum(x["requests"] for x in days),
        "days": days,
    }


def main():
    db = sys.argv[1] if len(sys.argv) > 1 else DB_DEFAULT
    out = {"ok": False}
    try:
        today = datetime.date.today().isoformat()
        pricing = load_pricing()
        con = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
        cur = con.cursor()
        q = (
            "select date(created_at,'unixepoch','localtime') as d, "
            "coalesce(app_type,''), coalesce(provider_id,''), coalesce(model,''), "
            "coalesce(cast(input_tokens as int),0), coalesce(cast(output_tokens as int),0), "
            "coalesce(cast(cache_read_tokens as int),0), coalesce(cast(cache_creation_tokens as int),0), "
            "coalesce(cast(total_cost_usd as real),0) "
            "from proxy_request_logs "
            "where created_at >= strftime('%s','now') - 7*86400"
        )
        cur.execute(q)
        ds_rows = []
        cc_rows = []
        agy_rows = []
        for d, app, prov, model, tin, tout, tcr, tcc, rec_usd in cur.fetchall():
            usd = calc_row_usd(model, tin, tout, tcr, tcc, rec_usd, pricing)
            m_low = model.lower()
            app_low = app.lower()
            prov_low = prov.lower()
            item = (d, 1, tin, tout, tcr, usd)
            if app_low == "agy" or prov_low == "_agy_session":
                agy_rows.append(item)
            else:
                if app_low == "claude" or prov_low == "_session":
                    cc_rows.append(item)
                if "deepseek" in m_low:
                    ds_rows.append(item)

        ds_bucket = build_bucket(ds_rows, today, "¥", USD_TO_CNY)
        cc_bucket = build_bucket(cc_rows, today, "¥", USD_TO_CNY)
        agy_bucket = build_bucket(agy_rows, today, "$", 1.0)

        out = {
            "ok": True,
            "date": today,
            # 默认顶层保持向后兼容（指向 DeepSeek 精确数据）
            "cost": ds_bucket["value"],
            "currency": ds_bucket["currency"],
            "requests": ds_bucket["requests"],
            "inputTokens": ds_bucket["inputTokens"],
            "outputTokens": ds_bucket["outputTokens"],
            "weekCost": ds_bucket["weekCost"],
            "weekRequests": ds_bucket["weekRequests"],
            "days": ds_bucket["days"],
            # 按来源拆分
            "deepseek": ds_bucket,
            "claude": cc_bucket,
            "agy": agy_bucket,
        }
    except Exception as e:
        out = {"ok": False, "error": str(e)}
    print(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
