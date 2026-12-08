# -*- coding: utf-8 -*-
"""获取电脑位置：优先 Windows 定位 API，失败回退 IP 定位。

Windows Geolocator 精度可达几十米，但需要系统定位服务开启；
IP 定位精度到城市级，作为兜底。结果缓存到 cache/location.json。
"""
import json, os, subprocess, sys, time
from pathlib import Path

DIR = Path(__file__).resolve().parent
CACHE = DIR / "cache" / "location.json"
PS1 = DIR / "scripts" / "get-geo.ps1"

# 缓存有效期：位置不会频繁变化，1 小时足够
TTL = 3600


def _run_ps():
    """调用 PowerShell 拿 Windows 定位。"""
    if not PS1.exists():
        return None
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(PS1)],
            capture_output=True, text=True, timeout=25,
        )
        out = (r.stdout or "").strip()
        if not out:
            return None
        data = json.loads(out)
        if data.get("ok"):
            return data
    except Exception:
        pass
    return None


def _reverse_geocode(lat, lon):
    """经纬度反查城市名。Windows 定位只给坐标，天气页需要城市名显示。

    用 bigdatacloud 的免费逆地理编码（无需 Key，支持中文）。
    """
    import urllib.request
    try:
        url = (
            "https://api.bigdatacloud.net/data/reverse-geocode-client"
            "?latitude=%s&longitude=%s&localityLanguage=zh"
        ) % (lat, lon)
        with urllib.request.urlopen(url, timeout=12) as r:
            d = json.load(r)
        city = d.get("city") or d.get("locality") or ""
        region = d.get("principalSubdivision") or ""
        country = d.get("countryName") or ""
        if city or region:
            return {"city": city, "region": region, "country": country}
    except Exception:
        pass
    return {}


def _ip_locate():
    """IP 定位兜底。"""
    import urllib.request
    try:
        url = "http://ip-api.com/json/?lang=zh-CN&fields=status,country,regionName,city,lat,lon,timezone"
        with urllib.request.urlopen(url, timeout=10) as r:
            d = json.load(r)
        if d.get("status") == "success":
            return {
                "ok": True,
                "source": "ip",
                "lat": d["lat"],
                "lon": d["lon"],
                "city": d.get("city") or "",
                "region": d.get("regionName") or "",
                "country": d.get("country") or "",
                "timezone": d.get("timezone") or "",
                "accuracy": None,
            }
    except Exception:
        pass
    return None


def locate(force=False):
    """获取位置，带缓存。

    @param force 忽略缓存强制刷新
    @returns dict {ok, source, lat, lon, city, region, country, timezone, accuracy, at}
    """
    if not force:
        try:
            c = json.loads(CACHE.read_text(encoding="utf-8"))
            if c.get("ok") and time.time() - c.get("at", 0) < TTL:
                # 缓存里缺城市名（早期版本只存了坐标）时补查一次，
                # 否则天气页会一直显示「当前位置」。
                if not c.get("city") and c.get("lat") is not None:
                    geo = _reverse_geocode(c["lat"], c["lon"])
                    if geo.get("city"):
                        c.update(geo)
                        try:
                            CACHE.write_text(json.dumps(c, ensure_ascii=False), encoding="utf-8")
                        except OSError:
                            pass
                return c
        except (OSError, ValueError):
            pass

    loc = _run_ps()
    if not loc:
        loc = _ip_locate()
    if not loc:
        return {"ok": False, "error": "定位失败"}

    # Windows 定位只给坐标，补一次逆地理编码拿城市名
    if loc.get("source") == "windows" and not loc.get("city"):
        geo = _reverse_geocode(loc["lat"], loc["lon"])
        loc.update(geo)

    loc["at"] = time.time()
    try:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text(json.dumps(loc, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass
    return loc


def weather_query(loc):
    """把位置转成 WeatherAPI 的查询串：优先经纬度，避免同名城市。"""
    if loc.get("lat") is not None and loc.get("lon") is not None:
        return "%.4f,%.4f" % (loc["lat"], loc["lon"])
    return loc.get("city") or ""


if __name__ == "__main__":
    force = "--force" in sys.argv
    loc = locate(force=force)
    print(json.dumps(loc, ensure_ascii=False))
    sys.exit(0 if loc.get("ok") else 1)
