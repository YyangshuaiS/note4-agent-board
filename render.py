# -*- coding: utf-8 -*-
"""多 Agent 状态 -> NOTE4 400x300 16 灰阶自适应状态板渲染器。

页面体系（共 3 页 + 4 个高优先级交互覆盖层）：
  - Page 0 (1/3): Agent 总控台 —— 按活跃会话数自适应（0=待机 / 1=单焦点 / 2+=多卡片矩阵）
  - Page 1 (2/3): Agent 焦点详情 —— 查看单个会话完整动作与最近 5 步轨迹（确认键切焦点）
  - Page 2 (3/3): 费用与用量统计 —— 今日花费、账户余额与近 7 日柱状图
"""
import sys
import json
import time
import datetime
from PIL import Image, ImageDraw, ImageFont

W, H = 400, 300
M = 12
HEADER_H = 32
FOOTER_H = 26
FOOTER_Y = H - FOOTER_H

REG = r"C:\Windows\Fonts\msyh.ttc"
BOLD = r"C:\Windows\Fonts\msyhbd.ttc"

# 16 灰阶语义色板（同时保留 1px 描边与符号，兼容云端 1bit 回退）
C_BLACK = 0
C_DARK = 68
C_MID = 136
C_LINE = 196
C_CARD = 236
C_WHITE = 255

STATUS = {
    "running": ("运行中", "工作中"),
    "waiting": ("等你确认", "需要处理"),
    "idle": ("空闲", "待命中"),
    "done": ("已完成", "本轮结束"),
    "error": ("出错", "需要查看"),
    "offline": ("未连接", "等待事件"),
}

STATUS_SHORT = {
    "running": "运行中",
    "waiting": "待确认",
    "idle": "空闲",
    "done": "已完成",
    "error": "出错",
    "offline": "未连接",
}

_FONT_CACHE = {}


def font(path, size):
    key = (path, size)
    if key not in _FONT_CACHE:
        try:
            _FONT_CACHE[key] = ImageFont.truetype(path, size)
        except Exception:
            _FONT_CACHE[key] = ImageFont.load_default()
    return _FONT_CACHE[key]


def tw(d, s, f):
    if not s:
        return 0
    b = d.textbbox((0, 0), s, font=f)
    return b[2] - b[0]


def th(d, s, f):
    if not s:
        return 0
    b = d.textbbox((0, 0), s, font=f)
    return b[3] - b[1]


def fit(d, s, f, maxw):
    if not s or maxw <= 0:
        return ""
    if tw(d, s, f) <= maxw:
        return s
    out = s
    while out and tw(d, out + "…", f) > maxw:
        out = out[:-1]
    return (out + "…") if out else ""


def wrap(d, s, f, maxw, maxlines):
    if not s:
        return [""]
    lines, cur = [], ""
    for ch in s:
        if ch in "\r\n":
            lines.append(cur)
            cur = ""
            continue
        if tw(d, cur + ch, f) > maxw:
            lines.append(cur)
            cur = ch
        else:
            cur += ch
    if cur:
        lines.append(cur)
    out = []
    for i, ln in enumerate(lines):
        if len(out) >= maxlines:
            break
        last = (i == maxlines - 1) and (len(lines) > maxlines or i < len(lines) - 1)
        out.append(fit(d, ln, f, maxw) if last else ln)
    return out or [""]


def money(v, cur="¥"):
    if v is None:
        return "--"
    try:
        return "{0}{1:.2f}".format(cur, float(v))
    except Exception:
        return "--"


def draw_check(d, x, y, color, size=9):
    """矢量小对勾，避免不同字体缺少 ✓ 字形变成豆腐块。"""
    d.line([x, y + size // 2, x + size // 3, y + size - 1], fill=color, width=2)
    d.line([x + size // 3, y + size - 1, x + size, y + 1], fill=color, width=2)


def draw_status_dot(d, x, y, status, fg, bg, inv=False):
    """矢量状态图标（8x8）。"""
    if status == "waiting":
        # 醒目感叹号方点
        d.rectangle([x, y, x + 8, y + 8], fill=fg)
        d.line([x + 4, y + 1, x + 4, y + 5], fill=bg, width=1)
        d.point((x + 4, y + 7), fill=bg)
    elif status == "running":
        d.ellipse([x, y, x + 8, y + 8], fill=fg)
    elif status == "done":
        draw_check(d, x, y, fg, size=8)
    elif status == "error":
        d.line([x + 1, y + 1, x + 7, y + 7], fill=fg, width=2)
        d.line([x + 7, y + 1, x + 1, y + 7], fill=fg, width=2)
    else:
        d.ellipse([x + 1, y + 1, x + 7, y + 7], outline=fg, width=1)


def draw_agent_badge(d, x, y, tag, inverted=False, compact=False):
    """画 Agent 身份徽标胶囊（如 CC / AGY / CDX），返回右边缘 x 坐标。"""
    tag = (tag or "AGT").upper()[:4]
    f = font(BOLD, 10 if compact else 11)
    pad_x = 5 if compact else 6
    h = 16 if compact else 18
    w = tw(d, tag, f) + pad_x * 2

    if inverted:
        # 黑底反白卡片里：白底黑字实心徽标
        d.rounded_rectangle([x, y, x + w, y + h], radius=3, fill=C_WHITE, outline=C_WHITE, width=1)
        d.text((x + pad_x, y + (1 if compact else 1)), tag, font=f, fill=C_BLACK)
    elif tag == "CC":
        # Claude Code：纯黑实心胶囊
        d.rounded_rectangle([x, y, x + w, y + h], radius=3, fill=C_BLACK)
        d.text((x + pad_x, y + (1 if compact else 1)), tag, font=f, fill=C_WHITE)
    elif tag == "AGY":
        # Antigravity：深灰实心 + 黑框（1bit 降级下仍清晰可辨）
        d.rounded_rectangle([x, y, x + w, y + h], radius=3, fill=C_DARK, outline=C_BLACK, width=1)
        d.text((x + pad_x, y + (1 if compact else 1)), tag, font=f, fill=C_WHITE)
    else:
        # Codex / Cursor / Gemini / 其他：白底黑框
        d.rounded_rectangle([x, y, x + w, y + h], radius=3, fill=C_WHITE, outline=C_BLACK, width=1)
        d.text((x + pad_x, y + (1 if compact else 1)), tag, font=f, fill=C_BLACK)

    return x + w


def battery_icon(d, x, y, pct, charging, fg, bg, w=48, h=16, f_num=None):
    """画电池图标：外框 + 正极凸起 + 按电量填充 + 框内百分比数字。"""
    d.rectangle([x, y, x + w, y + h], outline=fg, width=2)
    d.rectangle([x + w + 2, y + 4, x + w + 4, y + h - 4], fill=fg)

    if pct is None:
        return x + w + 4

    pct = max(0, min(100, int(pct)))
    inner_x0, inner_y0 = x + 3, y + 3
    inner_w, inner_h = w - 5, h - 5
    fill_w = int(round(inner_w * pct / 100.0))
    if fill_w > 0:
        d.rectangle([inner_x0, inner_y0, inner_x0 + fill_w - 1, inner_y0 + inner_h - 1], fill=fg)

    if charging:
        cx = x + w // 2
        cy = y + h // 2
        d.polygon([
            (cx + 2, cy - 5), (cx - 4, cy + 1), (cx - 1, cy + 1),
            (cx - 1, cy + 5), (cx + 5, cy - 1), (cx + 2, cy - 1),
        ], fill=bg)
        return x + w + 4

    if f_num is not None:
        txt = str(pct)
        tw_ = tw(d, txt, f_num)
        tx = x + (w - tw_) // 2
        ty = y + (h - 13) // 2
        center_x = tx + tw_ / 2
        color = bg if center_x <= inner_x0 + fill_w else fg
        d.text((tx, ty), txt, font=f_num, fill=color)
    return x + w + 4


def draw_top_battery(d, state, right_x, fg, bg):
    """在顶栏右侧画电量图标，返回其左侧可用边界 x。"""
    bat = state.get("battery") or {}
    if not bat:
        return right_x
    pct = bat.get("percent")
    chg = bool(bat.get("charging"))
    f_num = font(BOLD, 10)
    icon_x = right_x - 52
    battery_icon(d, icon_x, 8, pct, chg, fg, bg, w=48, h=16, f_num=f_num)
    left_x = icon_x
    if pct is not None and pct <= 20 and not chg:
        d.text((left_x - 9, 8), "!", font=font(BOLD, 12), fill=fg)
        left_x -= 10
    return left_x - 8


def draw_header(d, state, title, right_text="", badge_tag="", bar_bg=C_BLACK, bar_fg=C_WHITE):
    """统一顶栏（32px 高）：左侧可选徽标 + 标题，右侧电量 + 时间/文案。"""
    d.rectangle([0, 0, W, HEADER_H], fill=bar_bg)
    f_title = font(BOLD, 14)
    f_right = font(REG, 12)

    rx = W - M
    if right_text:
        rw = tw(d, right_text, f_right)
        d.text((rx - rw, 8), right_text, font=f_right, fill=bar_fg)
        rx = rx - rw - 8

    avail_right = draw_top_battery(d, state, rx, bar_fg, bar_bg)

    lx = M
    if badge_tag:
        lx = draw_agent_badge(d, lx, 7, badge_tag, inverted=(bar_bg == C_BLACK), compact=False) + 7

    title_w = max(20, avail_right - lx)
    d.text((lx, 7), fit(d, title, f_title, title_w), font=f_title, fill=bar_fg)


def draw_footer(d, left_text, right_text, inv=False):
    """统一底栏（26px 高）：浅灰底纹 + 左右单行信息。"""
    f_tiny = font(REG, 10)
    if inv:
        d.line([0, FOOTER_Y, W, FOOTER_Y], fill=C_WHITE, width=1)
        fg = C_WHITE
    else:
        d.rectangle([0, FOOTER_Y, W, H], fill=C_CARD)
        d.line([0, FOOTER_Y, W, FOOTER_Y], fill=C_LINE, width=1)
        fg = C_DARK

    rw = tw(d, right_text, f_tiny)
    d.text((W - M - rw, FOOTER_Y + 6), right_text, font=f_tiny, fill=fg)
    max_lw = W - 2 * M - rw - 10
    d.text((M, FOOTER_Y + 6), fit(d, left_text, f_tiny, max_lw), font=f_tiny, fill=fg)


def _ds_cost(state):
    """合并 DeepSeek 官方余额差值账本（权威）与本地日志估算（历史兜底）。"""
    cost = state.get("cost") or {}
    base = dict(cost.get("deepseek") or cost)
    bal = state.get("balance") or {}
    ledger = bal.get("ledger") or {}
    if ledger.get("todaySpent") is not None:
        base["value"] = ledger["todaySpent"]
        base["currency"] = ledger.get("currency") or base.get("currency") or "¥"
        base["fromLedger"] = True
    # 合并近 7 日：账本有官方记录的日期覆盖本地估算
    by_date = {str(x.get("date", "")): dict(x) for x in (base.get("days") or [])}
    for rec in (ledger.get("days") or []):
        d = str(rec.get("date", ""))
        if not d:
            continue
        prev = by_date.get(d) or {"date": d, "requests": 0}
        prev["cost"] = rec.get("cost", 0)
        prev["fromLedger"] = True
        by_date[d] = prev
    days = [by_date[k] for k in sorted(by_date.keys())]
    base["days"] = days
    base["weekCost"] = round(sum(float(x.get("cost") or 0) for x in days[-7:]), 4)
    return base


def _agy_cost(state):
    cost = state.get("cost") or {}
    return cost.get("agy") or {}


def _page_tag(state, default_num=1):
    tot = int(state.get("totalPages") or 2)
    num = int(state.get("page") or 0) + 1
    if num < 1 or num > tot:
        num = min(default_num, tot)
    return "{0}/{1}".format(num, tot)


def finance_summary(state):
    """按当前活跃 Agent/模型动态拼装底栏速览：绝不张冠李戴。"""
    mode = state.get("billingMode") or "deepseek"
    aq = state.get("agyQuota") or {}
    gem = aq.get("gemini") or {}
    h5 = gem.get("h5") or {}
    d7 = gem.get("d7") or {}
    ds = _ds_cost(state)
    bal = state.get("balance") or {}

    if mode == "gemini":
        parts = []
        if h5.get("percent") is not None:
            parts.append("5h剩{0}%".format(h5["percent"]))
        if d7.get("percent") is not None:
            parts.append("7d剩{0}%".format(d7["percent"]))
        if parts:
            return "Gemini " + " · ".join(parts)
        agy = _agy_cost(state)
        return "AGY 今日 {0} 次请求".format(agy.get("requests") or 0)

    if mode == "both":
        parts = []
        if bal.get("value") is not None:
            parts.append("DS余{0}{1:.0f}".format(bal.get("currency", "¥"), float(bal["value"])))
        g_parts = []
        if h5.get("percent") is not None:
            g_parts.append("5h {0}%".format(h5["percent"]))
        if d7.get("percent") is not None:
            g_parts.append("7d {0}%".format(d7["percent"]))
        if g_parts:
            parts.append("Gem " + "/".join(g_parts))
        if parts:
            return " · ".join(parts)

    if mode == "other":
        m = str(state.get("claudeModel") or state.get("model") or "Agent").split("/")[-1]
        st = state.get("stats") or {}
        return "{0} · 今日工具 {1} 次".format(m, st.get("todayTools", 0))

    # deepseek
    parts = []
    if ds.get("value") is not None:
        parts.append("DS今日 " + money(ds.get("value"), ds.get("currency", "¥")))
    if bal.get("value") is not None:
        parts.append("余 " + money(bal.get("value"), bal.get("currency", "¥")))
    if not parts:
        st = state.get("stats") or {}
        parts.append("今日工具 {0} 次".format(st.get("todayTools", 0)))
    return " · ".join(parts)


# =====================================================================
# Page 1/3：Agent 总控台（形态 A 多 Agent 卡片 / 形态 B 单焦点 / 形态 C 待机）
# =====================================================================

def render_multi_agents(state, out_path):
    """形态 A：多 Agent 并行卡片矩阵（2~4 张自适应卡片）。"""
    rows = state.get("sessionList") or []
    st = state.get("stats") or {}
    n_total = int(st.get("sessions") or len(rows))
    n_run = int(st.get("running") or sum(1 for r in rows if r.get("status") == "running"))
    n_wait = int(st.get("waiting") or sum(1 for r in rows if r.get("status") == "waiting"))

    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    # 顶栏聚合状态
    summary_parts = []
    if n_wait > 0:
        summary_parts.append("{0}待确认".format(n_wait))
    if n_run > 0:
        summary_parts.append("{0}运行".format(n_run))
    if not summary_parts:
        summary_parts.append("{0}个会话".format(n_total))
    header_title = "{0} AGENTS · {1}".format(n_total, " ".join(summary_parts))
    draw_header(d, state, header_title, right_text=state.get("updatedAt", ""))

    # 卡片区：y = 38 .. 268（净高 230px）
    show = rows[:4]
    n = len(show)
    area_top = 38
    area_h = FOOTER_Y - 6 - area_top  # 230px
    gap = 6 if n <= 3 else 5
    card_h = (area_h - gap * (n - 1)) // n

    f_proj = font(BOLD, 15 if n == 2 else (14 if n == 3 else 13))
    f_act = font(BOLD, 15 if n == 2 else 12)
    f_det = font(REG, 12 if n <= 3 else 11)
    f_meta = font(REG, 10)
    f_st = font(BOLD, 11)

    for i, s in enumerate(show):
        y0 = area_top + i * (card_h + gap)
        y1 = y0 + card_h
        x0, x1 = M, W - M
        status = s.get("status") or "idle"
        is_wait = (status == "waiting")
        is_run = (status == "running")
        is_done = (status == "done")

        # 卡片背景与边框（16 灰阶层级）
        if is_wait:
            d.rounded_rectangle([x0, y0, x1, y1], radius=4, fill=C_BLACK, outline=C_BLACK, width=1)
            fg_main, fg_sub, fg_dim = C_WHITE, C_WHITE, C_LINE
        elif is_run:
            d.rounded_rectangle([x0, y0, x1, y1], radius=4, fill=C_CARD, outline=C_DARK, width=1)
            d.rectangle([x0, y0 + 2, x0 + 4, y1 - 2], fill=C_BLACK)
            fg_main, fg_sub, fg_dim = C_BLACK, C_DARK, C_MID
        elif is_done:
            d.rounded_rectangle([x0, y0, x1, y1], radius=4, fill=C_WHITE, outline=C_MID, width=1)
            d.rectangle([x0, y0 + 2, x0 + 3, y1 - 2], fill=C_MID)
            fg_main, fg_sub, fg_dim = C_DARK, C_MID, C_MID
        else:
            d.rounded_rectangle([x0, y0, x1, y1], radius=4, fill=C_WHITE, outline=C_LINE, width=1)
            fg_main, fg_sub, fg_dim = C_MID, C_MID, C_MID

        # 第一行：[Agent徽标] 项目名  ...  状态 + 耗时
        pad_l = x0 + 10
        pad_r = x1 - 8
        row1_y = y0 + (8 if n <= 3 else 6)

        st_label = STATUS_SHORT.get(status, status)
        el = str(s.get("elapsed") or "")
        right_str = (st_label + " · " + el) if el and el != "--" else st_label
        rw = tw(d, right_str, f_st)
        # 状态小圆点/图标 + 状态文案
        draw_status_dot(d, pad_r - rw - 13, row1_y + 4, status, fg_main, C_BLACK if is_wait else C_WHITE, inv=is_wait)
        d.text((pad_r - rw, row1_y + 1), right_str, font=f_st, fill=fg_main)

        bx = draw_agent_badge(d, pad_l, row1_y, s.get("agentTag") or "AGT", inverted=is_wait, compact=(n == 4))
        proj_x = bx + 6
        proj_maxw = max(20, (pad_r - rw - 18) - proj_x)
        d.text((proj_x, row1_y - (1 if n <= 3 else 0)), fit(d, str(s.get("project") or "未命名"), f_proj, proj_maxw), font=f_proj, fill=fg_main)

        act = str(s.get("activity") or STATUS.get(status, ("", ""))[1])
        det = str(s.get("detail") or "")
        tools = int(s.get("tools") or 0)
        model = str(s.get("model") or "").split("/")[-1]

        if n == 2:
            # 宽敞双卡（110px 高）：动作单独大行 + 最多 2 行目标 + 底部元信息
            act_y = y0 + 34
            d.text((pad_l, act_y), fit(d, act, f_act, pad_r - pad_l - 80), font=f_act, fill=fg_main)
            if tools > 0:
                t_str = "{0}次工具".format(tools)
                tw_t = tw(d, t_str, f_meta)
                d.text((pad_r - tw_t, act_y + 4), t_str, font=f_meta, fill=fg_dim)
            if det:
                dy = y0 + 58
                for ln in wrap(d, det, f_det, pad_r - pad_l, 2):
                    d.text((pad_l, dy), ln, font=f_det, fill=fg_sub)
                    dy += 18
            elif model:
                d.text((pad_l, y0 + 62), fit(d, model, f_meta, pad_r - pad_l), font=f_meta, fill=fg_dim)
        elif n == 3:
            # 舒适三卡（72px 高）：动作+目标一行 + 底部工具/模型
            line2 = (act + " · " + det) if det else act
            d.text((pad_l, y0 + 31), fit(d, line2, f_det, pad_r - pad_l), font=f_det, fill=fg_sub)
            meta_parts = []
            if tools > 0:
                meta_parts.append("工具 {0} 次".format(tools))
            if model:
                meta_parts.append(model)
            if meta_parts:
                d.text((pad_l, y0 + 51), fit(d, " · ".join(meta_parts), f_meta, pad_r - pad_l), font=f_meta, fill=fg_dim)
        else:
            # 紧凑四卡（53px 高）：动作 + 目标单行
            line2 = (act + " · " + det) if det else act
            d.text((pad_l, y0 + 29), fit(d, line2, f_det, pad_r - pad_l), font=f_det, fill=fg_sub)

    # 底栏
    extra = len(rows) - len(show)
    left = ("+{0}更多 · ".format(extra) if extra > 0 else "") + finance_summary(state)
    right = "{0} · {1}".format(state.get("footerRight") or "本地直连", _page_tag(state, 1))
    draw_footer(d, left, right)

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_single_focus(state, out_path, session=None, page_num=1, focus_hint=""):
    """形态 B / Page 2 详情页：单 Agent 深度焦点视图（全宽动作 + 4~5 步轨迹）。"""
    s = session or {}
    status = s.get("status") or state.get("status") or "idle"
    agent_tag = s.get("agentTag") or state.get("agentTag") or "AGT"
    project = s.get("project") or state.get("project") or "NOTE4 状态板"
    act = s.get("activity") or state.get("activity") or STATUS.get(status, ("空闲", "待命中"))[1]
    det = s.get("detail") if session is not None else (state.get("detail") or "")
    model_raw = s.get("model") or state.get("model") or ""
    model = str(model_raw).split("/")[-1]
    tools = int(s.get("tools") if session is not None else ((state.get("stats") or {}).get("sessionTools") or 0))
    el = s.get("elapsed") if session is not None else ((state.get("stats") or {}).get("elapsed") or "--")
    recent = s.get("recent") if session is not None else (state.get("recent") or [])

    inv = (status == "waiting" and page_num == 1)
    bg, fg = (C_BLACK, C_WHITE) if inv else (C_WHITE, C_BLACK)
    sub_fg = C_LINE if inv else C_DARK
    dim_fg = C_LINE if inv else C_MID

    img = Image.new("L", (W, H), bg)
    d = ImageDraw.Draw(img)

    # 顶栏
    right_top = focus_hint if focus_hint else state.get("updatedAt", "")
    draw_header(
        d, state, project,
        right_text=right_top,
        badge_tag=agent_tag,
        bar_bg=(C_WHITE if inv else C_BLACK),
        bar_fg=(C_BLACK if inv else C_WHITE),
    )

    f_st = font(BOLD, 12)
    f_meta = font(REG, 11)
    f_big = font(BOLD, 20)
    f_det = font(REG, 13)
    f_sec = font(BOLD, 11)
    f_rec_b = font(BOLD, 12)
    f_rec = font(REG, 12)
    f_tiny = font(REG, 10)

    # 状态元信息行（y = 38..56）
    st_text = STATUS.get(status, STATUS["idle"])[0]
    draw_status_dot(d, M, 43, status, fg, bg, inv=inv)
    meta_left = "{0} · {1} · {2}次工具".format(st_text, el if el and el != "--" else "0s", tools)
    d.text((M + 13, 39), fit(d, meta_left, f_st, 225), font=f_st, fill=fg)
    if model:
        mw = tw(d, model, f_meta)
        model_fit = fit(d, model, f_meta, 145)
        mw = tw(d, model_fit, f_meta)
        d.text((W - M - mw, 40), model_fit, font=f_meta, fill=dim_fg)

    # 主动作卡片（y = 60..140）
    card_y0, card_y1 = 60, 140
    if inv:
        d.rounded_rectangle([M, card_y0, W - M, card_y1], radius=4, fill=C_BLACK, outline=C_WHITE, width=1)
        d.rectangle([M, card_y0 + 2, M + 4, card_y1 - 2], fill=C_WHITE)
    else:
        d.rounded_rectangle([M, card_y0, W - M, card_y1], radius=4, fill=C_CARD, outline=C_DARK if status == "running" else C_MID, width=1)
        d.rectangle([M, card_y0 + 2, M + 4, card_y1 - 2], fill=C_BLACK if status == "running" else C_MID)

    d.text((M + 12, card_y0 + 7), fit(d, act, f_big, W - 2 * M - 20), font=f_big, fill=fg)
    if det:
        dy = card_y0 + 36
        for ln in wrap(d, det, f_det, W - 2 * M - 20, 2):
            d.text((M + 12, dy), ln, font=f_det, fill=sub_fg)
            dy += 19
    else:
        sub_hint = STATUS.get(status, ("", ""))[1]
        d.text((M + 12, card_y0 + 40), sub_hint, font=f_det, fill=dim_fg)

    # 下半区：倒计时 或 最近轨迹（y = 148..268）
    timer = state.get("timer") if page_num == 1 else None
    if timer:
        rem = timer.get("remaining") or "--:--"
        f_clock = font(BOLD, 38)
        cw = tw(d, rem, f_clock)
        d.text(((W - cw) // 2, 158), rem, font=f_clock, fill=fg)
        tl = timer.get("label") or "倒计时"
        lw = tw(d, tl, f_det)
        d.text(((W - lw) // 2, 208), tl, font=f_det, fill=sub_fg)
        if timer.get("warning"):
            wt = "最后 2 分钟"
            ww = tw(d, wt, f_meta)
            d.text(((W - ww) // 2, 232), wt, font=f_meta, fill=fg)
    else:
        d.text((M, 148), "最近轨迹", font=f_sec, fill=dim_fg)
        d.line([M + 52, 155, W - M, 155], fill=(C_WHITE if inv else C_LINE), width=1)
        ry = 166
        max_items = 5 if page_num == 2 else 4
        step_h = 20 if max_items == 5 else 24
        if recent:
            for idx, item in enumerate(recent[:max_items]):
                is_first = (idx == 0)
                t_str = str(item.get("t") or "")
                d.text((M, ry + 1), t_str, font=f_tiny, fill=dim_fg)
                if item.get("done"):
                    draw_check(d, M + 34, ry + 4, dim_fg if not is_first else fg, size=8)
                else:
                    d.text((M + 34, ry), ">", font=f_rec_b, fill=fg)
                txt = str(item.get("text") or "")
                use_f = f_rec_b if is_first else f_rec
                use_c = fg if is_first else sub_fg
                d.text((M + 48, ry), fit(d, txt, use_f, W - 2 * M - 48), font=use_f, fill=use_c)
                ry += step_h
        else:
            d.text((M, 174), "暂无工具调用记录", font=f_det, fill=dim_fg)

    # 底栏
    if page_num == 2:
        ft = int(state.get("focusTotal") or 0)
        left = "确认键切换 Agent ({0}/{1})".format(int(state.get("focusIndex") or 1), ft) if ft > 1 else finance_summary(state)
        right = "↑↓ 翻页 · " + _page_tag(state, 2)
    else:
        left = finance_summary(state)
        right = "{0} · {1}".format(state.get("footerRight") or "本地直连", _page_tag(state, 1))
    draw_footer(d, left, right, inv=inv)

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_idle_dashboard(state, out_path):
    """形态 C：全部空闲时的清爽待机概览页。"""
    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    draw_header(d, state, "NOTE4 状态板", right_text=state.get("updatedAt", ""))

    f_big = font(BOLD, 24)
    f_sub = font(REG, 12)
    f_lab = font(REG, 11)
    f_val = font(BOLD, 18)
    f_tiny = font(REG, 10)

    timer = state.get("timer")
    if timer:
        rem = timer.get("remaining") or "--:--"
        f_clock = font(BOLD, 42)
        cw = tw(d, rem, f_clock)
        d.text(((W - cw) // 2, 62), rem, font=f_clock, fill=C_BLACK)
        tl = timer.get("label") or "倒计时"
        lw = tw(d, tl, f_sub)
        d.text(((W - lw) // 2, 118), tl, font=f_sub, fill=C_DARK)
    else:
        t1 = "待命中"
        d.text(((W - tw(d, t1, f_big)) // 2, 64), t1, font=f_big, fill=C_BLACK)
        t2 = "等待 Claude Code / Antigravity 事件"
        d.text(((W - tw(d, t2, f_sub)) // 2, 100), t2, font=f_sub, fill=C_MID)

    # 下方 3 张 KPI 浅灰卡片（y = 152..248），按当前 billingMode 匹配套餐
    mode = state.get("billingMode") or "deepseek"
    aq = state.get("agyQuota") or {}
    gem = aq.get("gemini") or {}
    st = state.get("stats") or {}
    if mode == "gemini" and (gem.get("h5") or gem.get("d7")):
        h5 = gem.get("h5") or {}
        d7 = gem.get("d7") or {}
        agy = _agy_cost(state)
        kpis = [
            ("Gemini 5H", h5.get("percentText") or "--", ("重置 " + h5["countdown"]) if h5.get("countdown") else "5小时限额"),
            ("Gemini 7D", d7.get("percentText") or "--", ("重置 " + d7["countdown"]) if d7.get("countdown") else "每周限额"),
            ("AGY 今日", "{0} 次".format(agy.get("requests") or 0), "7日 {0} 次".format(agy.get("weekRequests") or 0)),
        ]
    else:
        ds = _ds_cost(state)
        bal = state.get("balance") or {}
        kpis = [
            ("今日工具", "{0} 次".format(st.get("todayTools", 0)), "DS请求 {0} 次".format(ds.get("requests") or 0)),
            ("DS 今日花费", money(ds.get("value"), ds.get("currency", "¥")), "7日 " + money(ds.get("weekCost"), ds.get("currency", "¥"))),
            (fit(d, bal.get("label") or "余额", f_lab, 104), money(bal.get("value"), bal.get("currency", "¥")), "赠金 " + money(bal.get("granted"), bal.get("currency", "¥")) if bal.get("granted") is not None else ""),
        ]
    gap = 8
    cw = (W - 2 * M - gap * 2) // 3
    y0, y1 = 152, 248
    for i, (lab, val, sub) in enumerate(kpis):
        x0 = M + i * (cw + gap)
        x1 = x0 + cw
        d.rounded_rectangle([x0, y0, x1, y1], radius=4, fill=C_CARD, outline=C_LINE, width=1)
        d.text((x0 + 8, y0 + 10), fit(d, lab, f_lab, cw - 16), font=f_lab, fill=C_DARK)
        d.text((x0 + 8, y0 + 34), fit(d, val, f_val, cw - 16), font=f_val, fill=C_BLACK)
        if sub:
            d.text((x0 + 8, y0 + 68), fit(d, sub, f_tiny, cw - 16), font=f_tiny, fill=C_MID)

    left = "↑↓ 翻页 · 确认刷新"
    right = "{0} · {1}".format(state.get("footerRight") or "本地直连", _page_tag(state, 1))
    draw_footer(d, left, right)

    img.save(out_path, "PNG", optimize=True)
    return out_path


# =====================================================================
# Page 2/3：Agent 焦点详情页
# =====================================================================

def render_focus_detail(state, out_path):
    """Page 2/3：聚焦单个 Agent 查看完整动作与最近 5 步轨迹。"""
    focus = state.get("focusSession")
    if not focus:
        img = Image.new("L", (W, H), C_WHITE)
        d = ImageDraw.Draw(img)
        draw_header(d, state, "Agent 详情", right_text=state.get("updatedAt", ""))
        f_sub = font(REG, 14)
        msg = "当前暂无活跃 Agent 会话"
        d.text(((W - tw(d, msg, f_sub)) // 2, 134), msg, font=f_sub, fill=C_MID)
        draw_footer(d, finance_summary(state), "↑↓ 翻页 · 2/3")
        img.save(out_path, "PNG", optimize=True)
        return out_path

    fi = int(state.get("focusIndex") or 1)
    ft = int(state.get("focusTotal") or 1)
    hint = "{0}/{1}".format(fi, ft) if ft > 1 else state.get("updatedAt", "")
    return render_single_focus(state, out_path, session=focus, page_num=2, focus_hint=hint)


# =====================================================================
# Page 3/3：费用与用量统计页
# =====================================================================

def _draw_quota_bar(d, x, y, w, h, pct):
    """画 16 灰阶配额进度条（兼容 1bit）。"""
    d.rounded_rectangle([x, y, x + w, y + h], radius=2, fill=C_WHITE, outline=C_DARK, width=1)
    if pct is None:
        return
    p = max(0, min(100, int(pct)))
    fw = int(round((w - 2) * p / 100.0))
    if fw > 0:
        d.rectangle([x + 1, y + 1, x + 1 + fw, y + h - 1], fill=C_BLACK)


def render_gemini_stats(state, out_path):
    """Page 3/3（Gemini 套餐视图）：Google AI Pro 5H/7D 实时配额 + AGY 近 7 日请求柱状图。"""
    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    aq = state.get("agyQuota") or {}
    plan = aq.get("plan") or "Google AI Pro"
    draw_header(d, state, plan + " · Gemini", right_text=state.get("updatedAt", ""))

    f_lab = font(REG, 11)
    f_val = font(BOLD, 20)
    f_tiny = font(REG, 10)

    gem = aq.get("gemini") or {}
    h5 = gem.get("h5") or {}
    d7 = gem.get("d7") or {}

    gap = 8
    cw = (W - 2 * M - gap) // 2
    y0, y1 = 38, 108

    # 左卡：5 小时限额
    d.rounded_rectangle([M, y0, M + cw, y1], radius=4, fill=C_CARD, outline=C_LINE, width=1)
    d.text((M + 10, y0 + 6), "5小时剩余", font=f_lab, fill=C_DARK)
    h5_txt = h5.get("percentText") or "--"
    d.text((M + 10, y0 + 21), h5_txt, font=f_val, fill=C_BLACK)
    _draw_quota_bar(d, M + 10, y0 + 46, cw - 20, 7, h5.get("percent"))
    h5_sub = ("重置 " + h5["countdown"]) if h5.get("countdown") else (h5.get("resetTime") or "配额充足")
    d.text((M + 10, y0 + 55), fit(d, h5_sub, f_tiny, cw - 20), font=f_tiny, fill=C_MID)

    # 右卡：7 天每周限额
    rx0 = M + cw + gap
    d.rounded_rectangle([rx0, y0, rx0 + cw, y1], radius=4, fill=C_CARD, outline=C_LINE, width=1)
    d.text((rx0 + 10, y0 + 6), "7天剩余", font=f_lab, fill=C_DARK)
    d7_txt = d7.get("percentText") or "--"
    d.text((rx0 + 10, y0 + 21), d7_txt, font=f_val, fill=C_BLACK)
    _draw_quota_bar(d, rx0 + 10, y0 + 46, cw - 20, 7, d7.get("percent"))
    d7_sub = ("重置 " + d7["countdown"]) if d7.get("countdown") else (d7.get("resetTime") or "每周限额")
    d.text((rx0 + 10, y0 + 55), fit(d, d7_sub, f_tiny, cw - 20), font=f_tiny, fill=C_MID)

    # 下半区：AGY 近 7 日请求次数柱状图
    agy = _agy_cost(state)
    days = agy.get("days") or []
    by_date = {str(x.get("date", "")): x for x in days}
    today = datetime.date.today()
    series = []
    for i in range(6, -1, -1):
        day = today - datetime.timedelta(days=i)
        rec = by_date.get(day.isoformat()) or {}
        series.append({
            "label": day.strftime("%m/%d"),
            "requests": int(rec.get("requests") or 0),
            "is_today": (i == 0),
        })

    tot_req = sum(s["requests"] for s in series)
    d.text((M, 115), "AGY 近 7 日请求", font=font(BOLD, 11), fill=C_DARK)
    tot_str = "今日 {0} · 7日 {1} 次".format(agy.get("requests") or 0, tot_req)
    d.text((W - M - tw(d, tot_str, f_tiny), 116), tot_str, font=f_tiny, fill=C_MID)

    base_y = 246
    top_y = 146
    mid_y = (base_y + top_y) // 2
    d.line([M, top_y, W - M, top_y], fill=C_CARD, width=1)
    d.line([M, mid_y, W - M, mid_y], fill=C_CARD, width=1)

    max_v = max([s["requests"] for s in series] + [1])
    bar_w = 36
    bgap = (W - 2 * M - 7 * bar_w) // 6
    for i, s in enumerate(series):
        x = M + i * (bar_w + bgap)
        h = int((s["requests"] / max_v) * (base_y - top_y))
        h = max(h, 2 if s["requests"] > 0 else 0)
        if h > 0:
            d.rectangle([x, base_y - h, x + bar_w, base_y], fill=(C_BLACK if s["is_today"] else C_DARK))
        val = str(s["requests"])
        vw = tw(d, val, f_tiny)
        d.text((x + (bar_w - vw) // 2, base_y - h - 13), val, font=f_tiny, fill=(C_BLACK if s["is_today"] else C_DARK))
        lw = tw(d, s["label"], f_tiny)
        d.text((x + (bar_w - lw) // 2, base_y + 4), s["label"], font=f_tiny, fill=(C_BLACK if s["is_today"] else C_MID))

    d.line([M, base_y, W - M, base_y], fill=C_DARK, width=1)
    draw_footer(d, "确认键切换 DeepSeek 用量", "↑↓ 翻页 · " + _page_tag(state, 2))

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_stats(state, out_path):
    """Page 3/3：按当前视图自动呈现 Gemini 套餐配额 或 DeepSeek 准确费用与余额。"""
    if state.get("statsView") == "gemini" and state.get("agyQuota"):
        return render_gemini_stats(state, out_path)

    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    draw_header(d, state, "DeepSeek 费用与用量", right_text=state.get("updatedAt", ""))

    f_lab = font(REG, 11)
    f_val = font(BOLD, 20)
    f_tiny = font(REG, 10)

    cost = _ds_cost(state)
    bal = state.get("balance") or {}
    cur = cost.get("currency", "¥")

    # 顶部两张浅灰 KPI 卡片（y = 38..102）
    gap = 8
    cw = (W - 2 * M - gap) // 2
    y0, y1 = 38, 102

    # 左卡：今日花费
    d.rounded_rectangle([M, y0, M + cw, y1], radius=4, fill=C_CARD, outline=C_LINE, width=1)
    d.text((M + 10, y0 + 7), "今日消费 (DeepSeek)", font=f_lab, fill=C_DARK)
    d.text((M + 10, y0 + 23), money(cost.get("value"), cur), font=f_val, fill=C_BLACK)
    req_txt = "官方余额核算" if cost.get("fromLedger") else "{0} 次请求".format(cost.get("requests") or 0)
    d.text((M + 10, y0 + 47), req_txt, font=f_tiny, fill=C_MID)

    # 右卡：账户余额
    rx0 = M + cw + gap
    d.rounded_rectangle([rx0, y0, rx0 + cw, y1], radius=4, fill=C_CARD, outline=C_LINE, width=1)
    blabel = bal.get("label") or "DeepSeek 余额"
    bcur = bal.get("currency") or "¥"
    d.text((rx0 + 10, y0 + 7), fit(d, blabel, f_lab, cw - 20), font=f_lab, fill=C_DARK)
    d.text((rx0 + 10, y0 + 23), money(bal.get("value"), bcur), font=f_val, fill=C_BLACK)
    note = ""
    if bal.get("value") is None and bal.get("error"):
        note = "未配置"
    elif bal.get("toppedUp") is not None and bal.get("granted") is not None:
        note = "充{0}{1:.2f} · 赠{0}{2:.2f}".format(bcur, float(bal["toppedUp"]), float(bal["granted"]))
    elif bal.get("granted") is not None:
        note = "赠金 " + money(bal.get("granted"), bcur)
    elif bal.get("at"):
        mins = int((time.time() * 1000 - bal["at"]) / 60000)
        note = "刚刚更新" if mins < 1 else (str(mins) + "分钟前" if mins < 60 else str(mins // 60) + "小时前")
    if note:
        d.text((rx0 + 10, y0 + 47), fit(d, note, f_tiny, cw - 20), font=f_tiny, fill=C_MID)

    # 近 7 日柱状图（y = 112..262）
    days = cost.get("days") or []
    by_date = {str(x.get("date", "")): x for x in days}
    today = datetime.date.today()
    series = []
    for i in range(6, -1, -1):
        day = today - datetime.timedelta(days=i)
        rec = by_date.get(day.isoformat()) or {}
        series.append({
            "label": day.strftime("%m/%d"),
            "cost": float(rec.get("cost") or 0),
            "requests": int(rec.get("requests") or 0),
            "is_today": (i == 0),
        })

    total = sum(s["cost"] for s in series)
    reqs = sum(s["requests"] for s in series)

    d.text((M, 110), "DeepSeek 近 7 日", font=font(BOLD, 11), fill=C_DARK)
    tot_str = "合计 {0} · {1} 次".format(money(total, cur), reqs)
    d.text((W - M - tw(d, tot_str, f_tiny), 111), tot_str, font=f_tiny, fill=C_MID)

    base_y = 246
    top_y = 142
    mid_y = (base_y + top_y) // 2
    d.line([M, top_y, W - M, top_y], fill=C_CARD, width=1)
    d.line([M, mid_y, W - M, mid_y], fill=C_CARD, width=1)

    max_v = max([s["cost"] for s in series] + [0.0001])
    bar_w = 36
    bgap = (W - 2 * M - 7 * bar_w) // 6
    for i, s in enumerate(series):
        x = M + i * (bar_w + bgap)
        h = int((s["cost"] / max_v) * (base_y - top_y))
        h = max(h, 2 if s["cost"] > 0 else 0)
        if h > 0:
            bar_color = C_BLACK if s["is_today"] else C_DARK
            d.rectangle([x, base_y - h, x + bar_w, base_y], fill=bar_color)
        val = "{0:.2f}".format(s["cost"]) if s["cost"] >= 0.01 else ("0" if s["cost"] == 0 else ".01")
        vw = tw(d, val, f_tiny)
        d.text((x + (bar_w - vw) // 2, base_y - h - 13), val, font=f_tiny, fill=(C_BLACK if s["is_today"] else C_DARK))
        lw = tw(d, s["label"], f_tiny)
        d.text((x + (bar_w - lw) // 2, base_y + 4), s["label"], font=f_tiny, fill=(C_BLACK if s["is_today"] else C_MID))

    d.line([M, base_y, W - M, base_y], fill=C_DARK, width=1)

    foot_l = "确认键切换 Gemini 套餐" if state.get("agyQuota") else "确认键刷新余额与花费"
    draw_footer(d, foot_l, "↑↓ 翻页 · " + _page_tag(state, 2))

    img.save(out_path, "PNG", optimize=True)
    return out_path


# =====================================================================
# 高优先级交互覆盖层：Survey / Choice / Result / AskNotice
# =====================================================================

def render_survey(state, out_path):
    """多题问卷页：顶栏带来源 [Agent] 项目名。"""
    s = state.get("survey") or {}
    title = s.get("title") or ""
    source = s.get("source") or ""
    options = s.get("options") or []
    nav = s.get("nav") or []
    cursor = int(s.get("cursor") or 0)
    multi = bool(s.get("multi"))
    checked = set(int(x) for x in (s.get("checked") or []))
    sel = int(s.get("sel") if s.get("sel") is not None else -1)
    idx = int(s.get("index") or 1)
    total = int(s.get("total") or 1)
    hint = s.get("hint") or ""

    bg, fg = C_BLACK, C_WHITE
    img = Image.new("L", (W, H), bg)
    d = ImageDraw.Draw(img)

    f_title = font(REG, 14)
    f_opt = font(REG, 15)
    f_opt_b = font(BOLD, 15)
    f_tiny = font(REG, 10)

    hdr = (source + " · 提问") if source else "需要你选择"
    draw_header(d, state, hdr, right_text="{0}/{1}".format(idx, total), bar_bg=fg, bar_fg=bg)

    d.text((M, 40), fit(d, title, f_title, W - 2 * M), font=f_title, fill=fg)

    rows = list(options) + list(nav)
    opt_count = len(options)
    y = 64
    line_h = 34
    for i, text in enumerate(rows):
        selected = (i == cursor)
        if i < opt_count:
            if multi:
                mark = "[x] " if i in checked else "[ ] "
                label = ("> " if selected else "  ") + mark + str(i + 1) + ". " + str(text)
            else:
                mark = "(o) " if i == sel else "( ) "
                label = ("> " if selected else "  ") + mark + str(i + 1) + ". " + str(text)
        else:
            label = ("> " if selected else "  ") + str(text)
            if i == opt_count:
                d.line([M, y - 6, W - M, y - 6], fill=fg, width=1)
        label = fit(d, label, f_opt_b if selected else f_opt, W - 2 * M - 8)
        if selected:
            d.rectangle([M - 4, y - 4, W - M + 4, y + line_h - 10], fill=fg)
            d.text((M, y), label, font=f_opt_b, fill=bg)
        else:
            d.text((M, y), label, font=f_opt, fill=fg)
        y += line_h

    d.line([M, 266, W - M, 266], fill=fg, width=1)
    qp = int(state.get("queuePending") or 0)
    tip = hint if hint else "上下移动   确认键选择"
    if qp > 0 and not hint:
        tip = "还有 {0} 个 Agent 请求排队".format(qp)
    twx = tw(d, tip, f_tiny)
    d.text(((W - twx) // 2, 274), tip, font=f_tiny, fill=fg)

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_choice(state, out_path):
    """按键选择页（权限确认 / 单题提问）：顶栏带来源 [Agent] 项目名。"""
    c = state.get("choice") or {}
    title = c.get("title") or "需要你选择"
    source = c.get("source") or ""
    options = c.get("options") or []
    cursor = int(c.get("cursor") or 0)
    if cursor < 0 or cursor >= len(options):
        cursor = 0

    bg, fg = C_BLACK, C_WHITE
    img = Image.new("L", (W, H), bg)
    d = ImageDraw.Draw(img)

    f_title = font(BOLD, 16)
    f_opt = font(REG, 15)
    f_opt_b = font(BOLD, 15)
    f_tiny = font(REG, 10)

    hdr = (source + " · 确认") if source else "需要你选择"
    draw_header(d, state, hdr, right_text="上下选择", bar_bg=fg, bar_fg=bg)

    ty = 44
    for line in wrap(d, title, f_title, W - 2 * M, 2):
        d.text((M, ty), line, font=f_title, fill=fg)
        ty += 22

    multi = bool(c.get("multi"))
    checked = set(int(x) for x in (c.get("checked") or []))
    submit_row = (len(options) - 1) if multi else -1

    oy = max(ty + 10, 106)
    n_show = min(len(options), 4)
    avail = 260 - oy
    line_h = min(44, max(32, avail // max(1, n_show)))
    for i, opt in enumerate(options[:4]):
        y = oy + i * line_h
        selected = (i == cursor)
        if multi and i != submit_row:
            mark = "[x] " if i in checked else "[ ] "
            text = ("> " if selected else "  ") + mark + str(opt)
        else:
            text = ("> " if selected else "  ") + str(opt)
        text = fit(d, text, f_opt_b if selected else f_opt, W - 2 * M - 12)
        if multi and i == submit_row:
            d.line([M, y - 8, W - M, y - 8], fill=fg, width=1)
        if selected:
            d.rectangle([M - 4, y - 4, W - M + 4, y + line_h - 10], fill=fg)
            d.text((M, y), text, font=f_opt_b, fill=bg)
        else:
            d.text((M, y), text, font=f_opt, fill=fg)

    d.line([M, 266, W - M, 266], fill=fg, width=1)
    qp = int(state.get("queuePending") or 0)
    tip = "确认键勾选   选到「确认选择」提交" if multi else "上/下键切换   确认键确定"
    if qp > 0:
        tip = "还有 {0} 个 Agent 请求排队".format(qp)
    twx = tw(d, tip, f_tiny)
    d.text(((W - twx) // 2, 274), tip, font=f_tiny, fill=fg)

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_result(state, out_path):
    """选择提交后的回执页。"""
    r = state.get("result") or {}
    title = r.get("title") or "已提交"
    label = r.get("label") or ""

    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    f_big = font(BOLD, 24)
    f_body = font(REG, 15)
    f_tiny = font(REG, 11)

    draw_header(d, state, "已提交")

    d.rectangle([M, 60, M + 16, 76], outline=C_BLACK, width=2)
    draw_check(d, M + 3, 63, C_BLACK, size=10)
    d.text((M + 26, 59), fit(d, title, f_body, W - 2 * M - 26), font=f_body, fill=C_DARK)

    y = 98
    for line in wrap(d, label, f_big, W - 2 * M, 3):
        d.text((M, y), line, font=f_big, fill=C_BLACK)
        y += 34

    draw_footer(d, "已生效，稍后自动返回状态页", state.get("updatedAt", ""))

    img.save(out_path, "PNG", optimize=True)
    return out_path


def render_ask_notice(state, out_path):
    """提问提醒页：面板提问开关关闭时使用，顶栏带 Agent 徽标。"""
    n = state.get("askNotice") or {}
    question = n.get("question") or "Agent 有问题需要你回答"
    header = n.get("header") or ""
    options = n.get("options") or []
    count = int(n.get("count") or 1)
    project = n.get("project") or ""
    agent_tag = n.get("agentTag") or ""
    since = n.get("since") or ""

    img = Image.new("L", (W, H), C_WHITE)
    d = ImageDraw.Draw(img)

    f_q = font(BOLD, 16)
    f_opt = font(REG, 13)
    f_tiny = font(REG, 10)

    hdr = (project + " · 待回答") if project else "有提问待回答"
    draw_header(d, state, hdr, right_text=since, badge_tag=agent_tag)

    d.rounded_rectangle([M, 44, M + 44, 88], radius=4, fill=C_CARD, outline=C_BLACK, width=2)
    f_mark = font(BOLD, 32)
    mw = tw(d, "?", f_mark)
    d.text((M + (44 - mw) // 2, 46), "?", font=f_mark, fill=C_BLACK)

    tx = M + 56
    title = "Agent 在等你回答" if count <= 1 else "Agent 有 {0} 个问题等你回答".format(count)
    d.text((tx, 46), fit(d, title, f_q, W - M - tx), font=f_q, fill=C_BLACK)
    if header:
        d.text((tx, 70), fit(d, header, f_tiny, W - M - tx), font=f_tiny, fill=C_DARK)

    d.line([M, 98, W - M, 98], fill=C_LINE, width=1)
    qy = 108
    for line in wrap(d, question, f_q, W - 2 * M, 3):
        d.text((M, qy), line, font=f_q, fill=C_BLACK)
        qy += 24

    if options:
        oy = max(qy + 6, 174)
        for i, opt in enumerate(options[:3]):
            text = "· " + str(opt)
            d.text((M, oy + i * 19), fit(d, text, f_opt, W - 2 * M), font=f_opt, fill=C_DARK)

    draw_footer(d, "请回到 Agent 会话中回答，答完自动退出", since)

    img.save(out_path, "PNG", optimize=True)
    return out_path


# =====================================================================
# 主入口分发
# =====================================================================

def render(state, out_path):
    # 高优先级交互覆盖层
    if state.get("askNotice"):
        return render_ask_notice(state, out_path)
    if state.get("result"):
        return render_result(state, out_path)
    if state.get("survey"):
        return render_survey(state, out_path)
    if state.get("choice"):
        return render_choice(state, out_path)

    view = state.get("pageView")
    if view == "detail":
        return render_focus_detail(state, out_path)
    if view == "stats":
        return render_stats(state, out_path)
    if view is None:
        page = int(state.get("page") or 0)
        if page == 1:
            return render_focus_detail(state, out_path)
        if page == 2:
            return render_stats(state, out_path)

    # Page 0 (1/3)：Agent 总控台 —— 按活跃会话数自适应
    rows = state.get("sessionList") or []
    if len(rows) >= 2:
        return render_multi_agents(state, out_path)
    if len(rows) == 1:
        return render_single_focus(state, out_path, session=rows[0], page_num=1)
    return render_idle_dashboard(state, out_path)


if __name__ == "__main__":
    state = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    render(state, sys.argv[2])
