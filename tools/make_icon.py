"""Build a macOS app icon (1024px master + .iconset) from the AirLLM logo."""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy import ndimage

src, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
out_dir.mkdir(parents=True, exist_ok=True)

# 1. Extract the rocket (drop the grey circle and the wordmark)
a = np.array(Image.open(src).convert("RGBA")).astype(np.int16)
r, g, b, al = a[..., 0], a[..., 1], a[..., 2], a[..., 3]
blue = (b - r) > 40
rows_with_blue = np.where(blue.any(axis=1))[0]
# the wordmark starts after the first empty-row gap below the rocket
gap = next(y for y in range(rows_with_blue.min(), a.shape[0])
           if not blue[y].any() and y > rows_with_blue.min() + 50)
a = a[:gap]
r, g, b, al = a[..., 0], a[..., 1], a[..., 2], a[..., 3]

greyish = (np.abs(r - b) < 34) & (np.abs(g - b) < 26) & (r > 150)  # grey/white, low blue
background = (al < 20) | greyish
labels, _ = ndimage.label(background)
edge_labels = set(np.unique(np.concatenate(
    [labels[0], labels[-1], labels[:, 0], labels[:, -1]]))) - {0}
remove = np.isin(labels, list(edge_labels)) | (al < 20)

# soften the fringe where the grey circle was blended into the outline
fringe = ndimage.binary_dilation(remove, iterations=2) & ~remove
out = a.copy()
out[remove, 3] = 0
blueness = np.clip((b - r) / 120.0, 0, 1)
out[fringe, 3] = (255 * blueness[fringe]).astype(np.int16)
rocket = Image.fromarray(out.astype(np.uint8), "RGBA")
rocket = rocket.crop(rocket.getbbox())

# 2. Compose the 1024px icon on the macOS grid (824px body, 100px margin)
S, SS = 1024, 4                     # supersample for smooth edges
W = S * SS
body, margin = 824 * SS, 100 * SS


def squircle_mask(size, n=5.0):
    """Continuous-corner superellipse mask like macOS app icons."""
    t = np.linspace(0, 2 * np.pi, 2000)
    ct, st = np.cos(t), np.sin(t)
    x = np.sign(ct) * np.abs(ct) ** (2 / n)
    y = np.sign(st) * np.abs(st) ** (2 / n)
    pts = [(size / 2 + size / 2 * xi, size / 2 + size / 2 * yi) for xi, yi in zip(x, y)]
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).polygon(pts, fill=255)
    return m


mask = squircle_mask(body)

# tile fill: soft cool gradient + top glow (glass feel)
yy = np.linspace(0, 1, body)[:, None]
xx = np.linspace(0, 1, body)[None, :]
top, bot = np.array([250, 252, 255]), np.array([206, 222, 245])
fill = top * (1 - yy[..., None]) + bot * yy[..., None]
fill = np.broadcast_to(fill, (body, body, 3)).copy()
glow = np.exp(-(((xx - 0.3) / 0.45) ** 2 + ((yy - 0.05) / 0.35) ** 2))[..., None]
fill = fill + (255 - fill) * glow * 0.6
tile = Image.fromarray(np.clip(fill, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
tile.putalpha(mask)

# frosted glass disc (replaces the logo's grey circle)
disc_d = int(body * 0.62)
disc = Image.new("RGBA", (disc_d, disc_d), (0, 0, 0, 0))
dy = np.linspace(0, 1, disc_d)[:, None, None]
dfill = np.array([255, 255, 255]) * (1 - dy) + np.array([226, 236, 252]) * dy
dfill = np.broadcast_to(dfill, (disc_d, disc_d, 3))
dmask = Image.new("L", (disc_d, disc_d), 0)
ImageDraw.Draw(dmask).ellipse((0, 0, disc_d - 1, disc_d - 1), fill=200)
disc = Image.fromarray(dfill.astype(np.uint8), "RGB").convert("RGBA")
disc.putalpha(dmask)
rim = Image.new("RGBA", (disc_d, disc_d), (0, 0, 0, 0))
ImageDraw.Draw(rim).ellipse((6 * SS, 6 * SS, disc_d - 6 * SS, disc_d - 6 * SS),
                            outline=(255, 255, 255, 230), width=5 * SS)
disc_shadow = Image.new("RGBA", (disc_d + 200 * SS, disc_d + 200 * SS), (0, 0, 0, 0))
ImageDraw.Draw(disc_shadow).ellipse(
    (100 * SS, 120 * SS, 100 * SS + disc_d, 120 * SS + disc_d), fill=(40, 80, 160, 60))
disc_shadow = disc_shadow.filter(ImageFilter.GaussianBlur(40 * SS))

dpos = ((body - disc_d) // 2, int(body * 0.17))
tile.alpha_composite(disc_shadow, (dpos[0] - 100 * SS, dpos[1] - 100 * SS))
tile.alpha_composite(disc, dpos)
tile.alpha_composite(rim, dpos)

# rocket with a soft blue shadow
rw = int(body * 0.78)
rh = int(rocket.height * rw / rocket.width)
rk = rocket.convert("RGBa").resize((rw, rh), Image.BICUBIC).convert("RGBA")
# smooth then re-sharpen the alpha edge so the enlarged outline isn't jagged
ra = rk.split()[3].filter(ImageFilter.GaussianBlur(3.2 * SS))
ra = ra.point(lambda v: max(0, min(255, int((v - 118) * 2.6 + 128))))
rk.putalpha(ra)
rs = Image.new("RGBA", (rw + 160 * SS, rh + 160 * SS), (0, 0, 0, 0))
shadow_alpha = rk.split()[3].point(lambda v: v * 0.35)
rs.paste((30, 70, 170, 255), (80 * SS, 110 * SS), shadow_alpha)
rs = rs.filter(ImageFilter.GaussianBlur(22 * SS))
rpos = ((body - rw) // 2, (body - rh) // 2)
tile.alpha_composite(rs, (rpos[0] - 80 * SS, rpos[1] - 80 * SS))
tile.alpha_composite(rk, rpos)

# keep everything inside the squircle, then add a thin glass rim highlight
clipped = Image.new("RGBA", (body, body), (0, 0, 0, 0))
clipped.paste(tile, (0, 0), mask)
edge = mask.filter(ImageFilter.FIND_EDGES).filter(ImageFilter.GaussianBlur(2 * SS))
hl = np.array(edge).astype(float) * np.clip(1.2 - yy * 1.6, 0, 1)
hl_img = Image.new("RGBA", (body, body), (255, 255, 255, 0))
hl_img.putalpha(Image.fromarray(np.clip(hl, 0, 255).astype(np.uint8)))
clipped.alpha_composite(hl_img)

# canvas + standard macOS icon drop shadow
canvas = Image.new("RGBA", (W, W), (0, 0, 0, 0))
sh = Image.new("RGBA", (W, W), (0, 0, 0, 0))
sh.paste((0, 0, 0, 255), (margin, margin + 12 * SS), mask.point(lambda v: v * 0.3))
sh = sh.filter(ImageFilter.GaussianBlur(14 * SS))
canvas.alpha_composite(sh)
canvas.alpha_composite(clipped, (margin, margin))
master = canvas.resize((S, S), Image.LANCZOS)
master.save(out_dir / "icon_1024.png")

# 3. iconset for iconutil
iconset = out_dir / "AppIcon.iconset"
iconset.mkdir(exist_ok=True)
for base in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        px = base * scale
        name = f"icon_{base}x{base}{'@2x' if scale == 2 else ''}.png"
        master.resize((px, px), Image.LANCZOS).save(iconset / name)
print("ok", rocket.size)
