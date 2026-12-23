# -*- coding: utf-8 -*-
"""把 PNG 转成 NOTE4 本地推送所需的位流（已量化 + zlib 压缩）。

用法：pack.py <in.png> <out.bin> <mono|gray4|gray16> [色板JSON]
色板 JSON 形如 {"gray4":[0,85,170,255],"gray16":[0,17,...]}，缺省用均匀 16 级。
"""
import sys, json, zlib
import numpy as np
from PIL import Image

W, H = 400, 300
UNIFORM = {
    "gray4": [0, 85, 170, 255],
    "gray16": [int(round(i * 255 / 15)) for i in range(16)],
}


def srgb_to_linear(v):
    v = v / 255.0
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(v):
    v = np.clip(v, 0.0, 1.0)
    return np.where(v <= 0.0031308, v * 12.92, 1.055 * (v ** (1 / 2.4)) - 0.055)


def load_gray(png_path):
    im = Image.open(png_path).convert("RGBA")
    if im.size != (W, H):
        im = im.resize((W, H), Image.LANCZOS)
    bg = Image.new("RGBA", (W, H), (255, 255, 255, 255))
    im = Image.alpha_composite(bg, im).convert("RGB")
    rgb = np.asarray(im, dtype=np.float32)
    lin = srgb_to_linear(rgb)
    lum = 0.2126 * lin[..., 0] + 0.7152 * lin[..., 1] + 0.0722 * lin[..., 2]
    return np.clip(lum, 0.0, 1.0)  # 线性亮度 0..1


def nearest(lum, levels_srgb):
    levels_lin = srgb_to_linear(np.array(levels_srgb, dtype=np.float32))
    return np.abs(lum[..., None] - levels_lin[None, None, :]).argmin(axis=2).astype(np.uint8)


def pack_bits(idx, bpp):
    if bpp == 1:
        return np.packbits(idx.astype(np.uint8), axis=1).tobytes()
    if bpp == 2:
        return (((idx[:, 0::4] & 0x03) << 6) | ((idx[:, 1::4] & 0x03) << 4) | ((idx[:, 2::4] & 0x03) << 2) | (idx[:, 3::4] & 0x03)).astype(np.uint8).tobytes()
    return ((idx[:, 0::2] << 4) | idx[:, 1::2]).astype(np.uint8).tobytes()


def main():
    src, dst, fmt = sys.argv[1], sys.argv[2], (sys.argv[3] if len(sys.argv) > 3 else "gray16")
    palette = dict(UNIFORM)
    if len(sys.argv) > 4 and sys.argv[4]:
        try:
            palette.update(json.loads(sys.argv[4]))
        except Exception:
            pass

    lum = load_gray(src)

    if fmt == "mono":
        # 1 = 黑；用线性亮度阈值，等价设备端黑白端点
        idx = (lum < 0.5).astype(np.uint8)
        bpp = 1
    elif fmt == "gray4":
        idx = nearest(lum, palette["gray4"])
        bpp = 2
    else:
        idx = nearest(lum, palette["gray16"])
        bpp = 4

    raw = pack_bits(idx, bpp)
    data = zlib.compress(raw, 6)
    with open(dst, "wb") as f:
        f.write(data)
    print(json.dumps({"bytes": len(data), "raw": len(raw), "bpp": bpp, "format": fmt}))


if __name__ == "__main__":
    main()
