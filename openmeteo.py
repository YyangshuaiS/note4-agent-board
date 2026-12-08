# -*- coding: utf-8 -*-
"""Open-Meteo 数据源：免费、无需 API Key，把结果转成 WeatherAPI 格式。

天气项目 zectrix-weather-glass 只认 WeatherAPI 的 JSON 结构，
这里做一层适配，让没有 WeatherAPI Key 时也能显示真实天气。
"""
import json, urllib.request
from datetime import datetime, timezone

# WMO 天气代码 -> WeatherAPI 代码
# 参考：https://open-meteo.com/en/docs (WMO Weather interpretation codes)
WMO_TO_WEA = {
    0: 1000,   # 晴
    1: 1003,   # 大部晴朗 -> 多云
    2: 1003,   # 局部多云
    3: 1006,   # 阴
    45: 1135,  # 雾
    48: 1147,  # 冻雾
    51: 1150,  # 小毛毛雨
    53: 1153,  # 毛毛雨
    55: 1153,  # 大毛毛雨
    56: 1168,  # 冻毛毛雨
    57: 1171,  # 强冻毛毛雨
    61: 1183,  # 小雨
    63: 1189,  # 中雨
    65: 1195,  # 大雨
    66: 1198,  # 小冻雨
    67: 1201,  # 强冻雨
    71: 1213,  # 小雪
    73: 1219,  # 中雪
    75: 1225,  # 大雪
    77: 1237,  # 冰粒
    80: 1240,  # 阵雨
    81: 1243,  # 强阵雨
    82: 1246,  # 暴雨
    85: 1255,  # 阵雪
    86: 1258,  # 强阵雪
    95: 1273,  # 雷阵雨
    96: 1276,  # 强雷雨
    99: 1282,  # 强雷雪
}

# 风向角度 -> 方位
DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
        "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]


def _dir(deg):
    if deg is None:
        return ""
    try:
        return DIRS[int((float(deg) % 360) / 22.5 + 0.5) % 16]
    except (TypeError, ValueError):
        return ""


def fetch(lat, lon, city="", timeout=20):
    """拉取 Open-Meteo 预报，转成 WeatherAPI 结构。

    @returns dict 与 WeatherAPI forecast.json 兼容的 payload
    """
    url = (
        "https://api.open-meteo.com/v1/forecast"
        "?latitude=%.4f&longitude=%.4f"
        "&current=temperature_2m,relative_humidity_2m,apparent_temperature,"
        "is_day,weather_code,wind_speed_10m,wind_direction_10m"
        "&daily=weather_code,temperature_2m_max,temperature_2m_min,"
        "precipitation_probability_max,uv_index_max"
        "&timezone=auto&forecast_days=3"
    ) % (lat, lon)

    with urllib.request.urlopen(url, timeout=timeout) as r:
        d = json.load(r)

    cur = d.get("current") or {}
    daily = d.get("daily") or {}
    tz = d.get("timezone") or "Asia/Shanghai"

    # 当前时间（用接口返回的本地时间）
    now_str = cur.get("time") or datetime.now().isoformat()
    try:
        local_dt = datetime.fromisoformat(now_str)
        epoch = int(local_dt.replace(tzinfo=timezone.utc).timestamp())
    except (ValueError, TypeError):
        epoch = int(datetime.now(timezone.utc).timestamp())

    wcode = cur.get("weather_code")
    is_day = cur.get("is_day", 1)

    # 未来三天
    forecastday = []
    dates = daily.get("time") or []
    for i, date in enumerate(dates[:3]):
        dc = (daily.get("weather_code") or [None] * 3)[i]
        forecastday.append({
            "date": date,
            "day": {
                "maxtemp_c": (daily.get("temperature_2m_max") or [None] * 3)[i],
                "mintemp_c": (daily.get("temperature_2m_min") or [None] * 3)[i],
                "daily_chance_of_rain": (daily.get("precipitation_probability_max") or [None] * 3)[i],
                "uv": (daily.get("uv_index_max") or [None] * 3)[i],
                "condition": {"code": WMO_TO_WEA.get(dc, 1000)},
            },
        })

    return {
        "location": {
            "name": city or "当前位置",
            "tz_id": tz,
            "lat": d.get("latitude"),
            "lon": d.get("longitude"),
        },
        "current": {
            "last_updated_epoch": epoch,
            "temp_c": cur.get("temperature_2m"),
            "feelslike_c": cur.get("apparent_temperature"),
            "humidity": cur.get("relative_humidity_2m"),
            "wind_kph": cur.get("wind_speed_10m"),
            "wind_dir": _dir(cur.get("wind_direction_10m")),
            "uv": (daily.get("uv_index_max") or [None])[0],
            "is_day": is_day,
            "condition": {"code": WMO_TO_WEA.get(wcode, 1000)},
        },
        "forecast": {"forecastday": forecastday},
    }


if __name__ == "__main__":
    import sys
    lat = float(sys.argv[1]) if len(sys.argv) > 1 else 41.7428
    lon = float(sys.argv[2]) if len(sys.argv) > 2 else 123.3968
    print(json.dumps(fetch(lat, lon, "沈阳"), ensure_ascii=False, indent=2)[:800])
