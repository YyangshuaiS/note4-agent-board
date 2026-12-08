# -*- coding: utf-8 -*-
"""1bit 天气页：为云端墨卡（1bit 屏）设计的纯黑白版式。

云端推送的图片会被设备按 1bit 显示，原版「液态玻璃」照片质感二值化后
会糊成一片。这里改用白底黑字 + 线稿图标，硬阈值下依然清晰。

用法：
    python weather-1bit.py --output cache/weather-1bit.png
    python weather-1bit.py --output x.png --query 39.9042,116.4074 --city 北京
"""
import sys, os, json, argparse
from pathlib import Path
from datetime import datetime, timezone

WEATHER_ROOT = Path(os.environ.get("WEATHER_GLASS_ROOT") or (Path(__file__).resolve().parent.parent / "zectrix-weather-glass"))
DATA_DIR = Path(os.environ.get("WEATHER_GLASS_DATA") or (Path.home() / ".zectrix" / "weather-glass"))
sys.path.insert(0, str(WEATHER_ROOT / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from PIL import Image, ImageDraw, ImageFont
import icons
from model import normalize

S = 3
W, H = 400, 300


def font(size, bold=False):
    f = ImageFont.truetype(str(WEATHER_ROOT / "assets/fonts/NotoSansSC.ttf"), round(size * S))
    axes = f.get_variation_axes()
    f.set_variation_by_axes([
        700 if bold and a["name"] == b"Weight" else 450 if a["name"] == b"Weight" else a["default"]
        for a in axes
    ])
    return f


def fetch_model(lang="zh", city=None, query=None, ttl=900):
    try:
        cfg = json.loads((DATA_DIR / "settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cfg = {}
    api_key = os.environ.get("WEATHERAPI_KEY") or cfg.get("api_key", "")
    loc = None
    if not query:
        try:
            import locate
            loc = locate.locate()
        except Exception:
            loc = None
        if loc and loc.get("ok"):
            query = "%.4f,%.4f" % (loc["lat"], loc["lon"])
            if not city:
                city = loc.get("city") or None
    query = query or cfg.get("query") or "San Francisco"
    city = city or cfg.get("city_" + lang) or None
    # 没有 WeatherAPI Key 时走 Open-Meteo：优先用定位结果，
    # 其次解析 query 里的 "纬度,经度"，都没有才回退示例数据。
    if not api_key:
        lat = lon = None
        if loc and loc.get("ok"):
            lat, lon = loc["lat"], loc["lon"]
        elif "," in str(query):
            try:
                a, b = str(query).split(",", 1)
                lat, lon = float(a), float(b)
            except ValueError:
                lat = lon = None
        if lat is not None and lon is not None:
            import openmeteo
            payload = openmeteo.fetch(lat, lon, city or "")
            return normalize(payload, lang, city or None, None)
    if api_key:
        from provider import WeatherClient
        client = WeatherClient(DATA_DIR / "cache")
        payload, cached, error = client.fetch(api_key, query, ttl)
        return normalize(payload, lang, city, None)
    payload = json.loads((WEATHER_ROOT / "examples" / "forecast.json").read_text(encoding="utf-8"))
    now = datetime.fromtimestamp(payload["current"]["last_updated_epoch"], timezone.utc)
    return normalize(payload, lang, city, now)


def render(m):
    im = Image.new("L", (W * S, H * S), 255)
    d = ImageDraw.Draw(im)

    def text(x, y, t, size=11, bold=False, width=None, align="left"):
        """画一行字，返回实际宽度（CSS 像素）。超宽时自动缩字号，再不行就截断加省略号。"""
        t = str(t)
        while True:
            f = font(size, bold)
            length = d.textlength(t, font=f)
            if width is None or length <= width * S or size <= 7:
                break
            size -= 0.25
        if width is not None and length > width * S:
            while t and d.textlength(t + "…", font=f) > width * S:
                t = t[:-1]
            t += "…"
            length = d.textlength(t, font=f)
        if align == "right":
            x -= length / S
        elif align == "center":
            x -= length / (2 * S)
        d.text((round(x * S), round(y * S)), t, font=f, fill=0, anchor="lt")
        return length / S

    def icon(code, day, x, y, sz):
        """code 可以是 WMO/WeatherAPI 数字代码，也可以直接是图标 kind 名（wind/humidity/clear）。"""
        k = code if isinstance(code, str) else icons.kind(code)
        im.paste(0, (round(x * S), round(y * S)), icons.mask(k, day, round(sz * S)))

    def hline(x0, y, x1, w=1.6):
        d.line((x0 * S, y * S, x1 * S, y * S), fill=0, width=max(1, round(w * S)))

    def vline(x, y0, y1, w=1.2):
        d.line((x * S, y0 * S, x * S, y1 * S), fill=0, width=max(1, round(w * S)))

    # ── 顶栏：城市 / 日期 / 更新时间 ──────────────────────────
    text(14, 11, m["city"], 17, True, width=200)
    text(386, 11, m["date"], 10.5, width=170, align="right")
    text(386, 27, m["updated"], 8.6, width=196, align="right")
    hline(14, 43, 386, 2.2)

    # ── 主区：温度 + 天气描述（左） / 图标 + 高低温（右） ──────
    tsize = 88 if len(m["temp"]) <= 2 else 70 if len(m["temp"]) == 3 else 54
    tw = text(26, 54, m["temp"], tsize, True)
    text(26 + tw + 4, 96, "°C", 22, True)

    text(26, 150, m["condition"], 15, True, width=190)
    text(26, 172, m["feels"], 11, width=190)

    icon(m["code"], m["day"], 262, 50, 100)
    text(262, 156, "最高 %s°" % m["high"], 10.5, width=124, align="center")
    text(262, 172, "最低 %s°" % m["low"], 10.5, width=124, align="center")

    hline(14, 196, 386, 1.4)

    # ── 指标行：风 / 湿度 / UV ────────────────────────────────
    icon("wind", True, 20, 204, 19)
    text(43, 207, m["wind"], 10.2, True, width=100)
    icon("humidity", True, 152, 204, 19)
    text(175, 207, m["humidity"], 10.2, True, width=86)
    icon("clear", True, 272, 204, 19)
    text(295, 207, m["uv"], 10.5, True, width=80)

    hline(14, 230, 386, 1.4)

    # ── 三天预报 ──────────────────────────────────────────────
    for i, f in enumerate(m["days"]):
        x = 20 + i * 124
        text(x, 238, f["label"], 10.2, True, width=100)
        icon(f["code"], True, x - 1, 252, 32)
        text(x + 38, 253, f["high"] + "° / " + f["low"] + "°", 12, True, width=82)
        text(x + 38, 272, f["precip"], 9.2, width=82)
        if i:
            vline(x - 12, 238, 292, 1.2)

    # 硬阈值二值化：云端 dither=false 时设备就是这个效果，先在这里定死
    return im.resize((W, H), Image.Resampling.LANCZOS).point(lambda v: 255 if v > 128 else 0).convert("1")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--output", required=True)
    ap.add_argument("--lang", default="zh", choices=["zh", "en"])
    ap.add_argument("--city")
    ap.add_argument("--query")
    ap.add_argument("--ttl", type=int, default=900)
    ap.add_argument("--result", help="把结果 JSON 写到这个文件（避免依赖 stdout 管道）")
    a = ap.parse_args()
    m = fetch_model(a.lang, a.city, a.query, a.ttl)
    out = Path(a.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    render(m).save(out)
    result = {"ok": True, "city": m["city"], "temp": m["temp"], "condition": m["condition"]}
    if a.result:
        Path(a.result).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False))
