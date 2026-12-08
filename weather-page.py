# -*- coding: utf-8 -*-
"""天气完成页：调用 zectrix-weather-glass 渲染 400x300 天气墨卡。

作为 note4-board 的「完成页」使用：Agent 一轮执行完成后，
面板切到这张天气图，停留一段时间后自动退回状态页。

设计要点：
- 独立进程调用，天气项目出问题不影响主服务
- 结果缓存到 cache/weather.png，失败时保留上一张
- 支持无 Key 时用示例数据（便于先看效果）
"""
import sys, os, json, time, argparse
from pathlib import Path

WEATHER_ROOT = Path(os.environ.get("WEATHER_GLASS_ROOT") or (Path(__file__).resolve().parent.parent / "zectrix-weather-glass"))
DATA_DIR = Path(os.environ.get("WEATHER_GLASS_DATA") or (Path.home() / ".zectrix" / "weather-glass"))


def load_settings():
    """读取天气项目的本地设置（Key、城市、语言）。"""
    try:
        return json.loads((DATA_DIR / "settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def auto_locate():
    """自动定位：优先 Windows 定位，回退 IP 定位。"""
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import locate
        return locate.locate()
    except Exception:
        return {"ok": False}


def render_weather(out_path, lang="zh", city=None, query=None, api_key=None, ttl=900, use_location=True):
    """渲染一张天气图到 out_path。

    @returns dict {ok, source, error}
    """
    sys.path.insert(0, str(WEATHER_ROOT / "src"))
    from provider import WeatherClient, WeatherError
    from model import normalize
    from render import png

    cfg = load_settings()
    api_key = api_key or os.environ.get("WEATHERAPI_KEY") or cfg.get("api_key", "")
    lang = lang or cfg.get("lang") or "zh"

    # 位置优先级：显式参数 > 自动定位 > 天气项目设置 > 默认
    loc = None
    if use_location and not query:
        loc = auto_locate()
        if loc.get("ok"):
            query = "%.4f,%.4f" % (loc["lat"], loc["lon"])
            if not city:
                city = loc.get("city") or None
    query = query or cfg.get("query") or "San Francisco"
    city = city or cfg.get("city_" + lang) or None

    cache_dir = DATA_DIR / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)

    # 有 Key 走 WeatherAPI；没 Key 走 Open-Meteo（免费、无需注册）
    if not api_key and loc and loc.get("ok"):
        try:
            import openmeteo
            # 城市名优先用定位结果，其次用参数
            city_name = city or loc.get("city") or ""
            payload = openmeteo.fetch(loc["lat"], loc["lon"], city_name)
            m = normalize(payload, lang, city_name or None, None)
            data = png(m)
            Path(out_path).write_bytes(data)
            return {
                "ok": True, "source": "open-meteo", "error": None,
                "city": m.get("city"), "query": query,
                "located": True,
            }
        except Exception as e:
            return {"ok": False, "source": "open-meteo", "error": str(e)[:200]}

    if api_key:
        client = WeatherClient(cache_dir)
        try:
            payload, cached, error = client.fetch(api_key, query, ttl)
            m = normalize(payload, lang, city, None)
            if cached:
                m["stale"] = True
                m["updated"] = ("离线 · " if lang == "zh" else "Offline · ") + m["updated"]
            data = png(m)
            Path(out_path).write_bytes(data)
            return {
                "ok": True, "source": "api", "cached": cached, "error": error,
                "city": m.get("city"), "query": query,
                "located": bool(loc and loc.get("ok")),
            }
        except WeatherError as e:
            # 有缓存就退回缓存，没有就报错
            return {"ok": False, "source": "api", "error": str(e), "query": query}
    else:
        # 无 Key：用示例数据，方便先看效果
        payload = json.loads((WEATHER_ROOT / "examples" / "forecast.json").read_text(encoding="utf-8"))
        from datetime import datetime, timezone
        now = datetime.fromtimestamp(payload["current"]["last_updated_epoch"], timezone.utc)
        m = normalize(payload, lang, city, now)
        data = png(m)
        Path(out_path).write_bytes(data)
        return {
            "ok": True, "source": "sample", "error": None,
            "city": m.get("city"), "query": query,
            "located": bool(loc and loc.get("ok")),
        }


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--output", required=True)
    ap.add_argument("--lang", default="zh", choices=["zh", "en"])
    ap.add_argument("--city")
    ap.add_argument("--query")
    ap.add_argument("--ttl", type=int, default=900)
    ap.add_argument("--no-locate", action="store_true", help="不自动定位，用配置里的城市")
    a = ap.parse_args()
    r = render_weather(a.output, a.lang, a.city, a.query, ttl=a.ttl,
                       use_location=not a.no_locate)
    print(json.dumps(r, ensure_ascii=False))
    sys.exit(0 if r["ok"] else 1)
