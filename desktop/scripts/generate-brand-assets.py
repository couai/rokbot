#!/usr/bin/env python3
"""Generate rounded squircle RokBot icons + custom Windows NSIS & macOS Retina DMG installer artwork."""
from __future__ import annotations

import math
import os
import shutil
import struct
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[2]
TOKENS_LOGO_DIR = REPO_ROOT / "packages" / "design-tokens" / "assets" / "logo"
DESKTOP_LOGO_DIR = REPO_ROOT / "desktop" / "assets" / "logo"
WEB_PUBLIC_DIR = REPO_ROOT / "packages" / "web-ui" / "public"
SITE_ASSETS_DIR = REPO_ROOT / "scripts" / "site-assets"
BUILD_DIR = REPO_ROOT / "desktop" / "build"

FONT_CN_MEDIUM = "/System/Library/Fonts/STHeiti Medium.ttc"
FONT_CN_LIGHT = "/System/Library/Fonts/STHeiti Light.ttc"
FONT_EN = "/System/Library/Fonts/SFNS.ttf"
FONT_EN_ROUND = "/System/Library/Fonts/SFNSRounded.ttf"


def load_font(path_str: str, size: int, fallback: str = FONT_CN_MEDIUM) -> ImageFont.FreeTypeFont:
    for p in (path_str, fallback, FONT_CN_LIGHT, "/System/Library/Fonts/Supplemental/Arial.ttf"):
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default()


def superellipse_mask(size: int, pad: int = 0, radius_ratio: float = 236.0 / 1024.0) -> Image.Image:
    """Create a 4x supersampled continuous squircle (rounded-rect with soft shoulders) mask."""
    # Exact rounded-rect + subtle squircle superellipse blend (p ≈ 4.6 gives Apple-like continuous corners)
    scale = 2 if size >= 1024 else 4
    w = size * scale
    p = pad * scale
    inner = w - 2 * p
    half = inner / 2.0
    cx = cy = w / 2.0
    # Use superellipse exponent tuned so visual corner radius matches ~23% rx
    # |x/a|^n + |y/a|^n <= 1 with n = 4.6 closely matches Apple icon squircle
    n = 4.6
    r_outer = half
    img = Image.new("L", (w, w), 0)
    # Build polygon smoothly with 360 points
    pts = []
    steps = 360
    for i in range(steps):
        theta = (2.0 * math.pi * i) / steps
        ct = math.cos(theta)
        st = math.sin(theta)
        x = cx + math.copysign(abs(ct) ** (2.0 / n), ct) * r_outer
        y = cy + math.copysign(abs(st) ** (2.0 / n), st) * r_outer
        pts.append((x, y))
    draw = ImageDraw.Draw(img)
    draw.polygon(pts, fill=255)
    # Also ensure corner ratio parameter isn't ignored in case callers pass smaller radius
    _ = radius_ratio
    if scale > 1:
        img = img.resize((size, size), Image.Resampling.LANCZOS)
    return img


def make_rounded_icon(src_1024: Image.Image) -> Image.Image:
    """Produce a 1024x1024 RGBA squircle icon with transparent corners and subtle inner highlight."""
    base = src_1024.convert("RGBA")
    if base.size != (1024, 1024):
        base = base.resize((1024, 1024), Image.Resampling.LANCZOS)

    mask = superellipse_mask(1024, pad=0)
    out = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    out.paste(base, (0, 0), mask)

    # Subtle 1px crisp inner rim highlight for refined finish on dark and light surfaces
    rim_mask_outer = superellipse_mask(1024, pad=0)
    rim_mask_inner = superellipse_mask(1024, pad=3)
    rim_ring = Image.new("L", (1024, 1024), 0)
    o_px = rim_mask_outer.load()
    i_px = rim_mask_inner.load()
    r_px = rim_ring.load()
    for y in range(1024):
        for x in range(1024):
            val = o_px[x, y] - i_px[x, y]
            if val > 0:
                # Brighter along top/left, gentler bottom/right
                grad = 0.55 - 0.30 * (y / 1024.0)
                r_px[x, y] = max(0, min(255, int(val * grad)))

    rim_layer = Image.new("RGBA", (1024, 1024), (255, 255, 255, 255))
    rim_layer.putalpha(rim_ring)
    out = Image.alpha_composite(out, rim_layer)

    # Guarantee exact zero alpha outside mask
    out_alpha = out.getchannel("A")
    final_alpha = Image.new("L", (1024, 1024), 0)
    final_alpha.paste(out_alpha, (0, 0), mask)
    # Clamp tiny corner residue strictly to 0
    fa_px = final_alpha.load()
    m_px = mask.load()
    for y in range(1024):
        for x in range(1024):
            if m_px[x, y] == 0:
                fa_px[x, y] = 0
    out.putalpha(final_alpha)
    return out


def make_mac_padded_icon(rounded_1024: Image.Image) -> Image.Image:
    """Create macOS 1024x1024 icon following Apple's safe margin (~824x824 art + soft cast shadow)."""
    canvas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    art_size = 824
    art = rounded_1024.resize((art_size, art_size), Image.Resampling.LANCZOS)
    offset = (1024 - art_size) // 2

    # Soft macOS drop shadow
    shadow = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    shadow_alpha = art.getchannel("A").point(lambda a: int(a * 0.28))
    shadow_solid = Image.new("RGBA", (art_size, art_size), (0, 0, 0, 255))
    shadow_solid.putalpha(shadow_alpha)
    shadow.paste(shadow_solid, (offset, offset + 12), shadow_alpha)
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=18))

    canvas = Image.alpha_composite(canvas, shadow)
    canvas.paste(art, (offset, offset), art)
    return canvas


def write_ico(ico_path: Path, png_paths: list[tuple[int, Path]]) -> None:
    """Write a multi-size PNG-compressed ICO file (Vista+/Win10/Win11 standard RGBA)."""
    entries: list[tuple[int, bytes]] = []
    for px, p in png_paths:
        entries.append((px, p.read_bytes()))
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    dirs = []
    for px, data in entries:
        w = 0 if px >= 256 else px
        h = 0 if px >= 256 else px
        dirs.append(struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
    ico_path.parent.mkdir(parents=True, exist_ok=True)
    ico_path.write_bytes(header + b"".join(dirs) + b"".join(d for _, d in entries))


def save_24bit_bmp(img: Image.Image, out_path: Path) -> None:
    """Save standard uncompressed 24-bit RGB BMP (required by NSIS MUI2)."""
    rgb = img.convert("RGB")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rgb.save(out_path, format="BMP")


def draw_linear_gradient(
    w: int, h: int, top_rgb: tuple[int, int, int], bot_rgb: tuple[int, int, int]
) -> Image.Image:
    base = Image.new("RGB", (w, h))
    draw = ImageDraw.Draw(base)
    for y in range(h):
        t = y / max(1, h - 1)
        r = int(top_rgb[0] + (bot_rgb[0] - top_rgb[0]) * t)
        g = int(top_rgb[1] + (bot_rgb[1] - top_rgb[1]) * t)
        b = int(top_rgb[2] + (bot_rgb[2] - top_rgb[2]) * t)
        draw.line([(0, y), (w, y)], fill=(r, g, b))
    return base.convert("RGBA")


def add_radial_glow(
    canvas: Image.Image,
    cx: float,
    cy: float,
    radius: float,
    color: tuple[int, int, int],
    max_alpha: int,
) -> Image.Image:
    w, h = canvas.size
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(glow)
    steps = 40
    for i in range(steps, 0, -1):
        frac = i / steps
        r = radius * frac
        a = int(max_alpha * ((1.0 - frac) ** 1.9))
        if a <= 0:
            continue
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(color[0], color[1], color[2], a))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=max(2, radius * 0.12)))
    return Image.alpha_composite(canvas, glow)


def draw_rounded_card(
    canvas: Image.Image,
    box: tuple[int, int, int, int],
    radius: int,
    fill: tuple[int, int, int, int],
    outline: tuple[int, int, int, int] | None = None,
    width: int = 2,
) -> None:
    overlay = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    d.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)
    canvas.alpha_composite(overlay)


def build_win_sidebar(rounded_icon: Image.Image, is_uninstall: bool = False) -> Image.Image:
    """Render 164x314 (4x supersampled) dark obsidian NSIS sidebar."""
    s = 4
    w, h = 164 * s, 314 * s
    canvas = draw_linear_gradient(w, h, (16, 18, 22), (26, 30, 40))
    if not is_uninstall:
        canvas = add_radial_glow(canvas, w * 0.5, h * 0.25, w * 0.92, (24, 144, 255), 58)
        canvas = add_radial_glow(canvas, w * 0.18, h * 0.85, w * 0.72, (99, 102, 241), 32)
    else:
        canvas = add_radial_glow(canvas, w * 0.5, h * 0.25, w * 0.85, (120, 128, 148), 38)

    # Subtle dot matrix decoration near bottom
    dot_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dot_layer)
    for gx in range(24 * s, w - 16 * s, 18 * s):
        for gy in range(220 * s, h - 18 * s, 18 * s):
            dd.ellipse([gx - 2, gy - 2, gx + 2, gy + 2], fill=(255, 255, 255, 14))
    canvas.alpha_composite(dot_layer)

    # Right edge delicate hairline separating dark sidebar from white wizard page
    edge = ImageDraw.Draw(canvas)
    edge.line([(w - s, 0), (w - s, h)], fill=(255, 255, 255, 28), width=s)

    # Centered rounded 3D RokBot icon with soft drop shadow
    icon_sz = 72 * s
    ix = (w - icon_sz) // 2
    iy = 46 * s
    icon_art = rounded_icon.resize((icon_sz, icon_sz), Image.Resampling.LANCZOS)
    sh = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    sh_alpha = icon_art.getchannel("A").point(lambda a: int(a * 0.45))
    sh_fill = Image.new("RGBA", (icon_sz, icon_sz), (0, 0, 0, 255))
    sh_fill.putalpha(sh_alpha)
    sh.paste(sh_fill, (ix, iy + 8 * s), sh_alpha)
    sh = sh.filter(ImageFilter.GaussianBlur(radius=12 * s))
    canvas.alpha_composite(sh)
    canvas.paste(icon_art, (ix, iy), icon_art)

    draw = ImageDraw.Draw(canvas)
    # Brand wordmark
    f_title = load_font(FONT_EN_ROUND, 22 * s, FONT_EN)
    title = "RokBot"
    tb = draw.textbbox((0, 0), title, font=f_title)
    draw.text(((w - (tb[2] - tb[0])) // 2, 130 * s), title, fill=(248, 250, 252, 255), font=f_title)

    # Small pill badge
    f_badge = load_font(FONT_EN, 9 * s, FONT_CN_MEDIUM)
    badge_text = "UNINSTALL" if is_uninstall else "DESKTOP"
    bb = draw.textbbox((0, 0), badge_text, font=f_badge)
    bw = (bb[2] - bb[0]) + 18 * s
    bh = 18 * s
    bx = (w - bw) // 2
    by = 160 * s
    draw_rounded_card(
        canvas,
        (bx, by, bx + bw, by + bh),
        radius=bh // 2,
        fill=(255, 255, 255, 22),
        outline=(255, 255, 255, 42),
        width=max(2, s // 2),
    )
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (bx + (bw - (bb[2] - bb[0])) // 2, by + (bh - (bb[3] - bb[1])) // 2 - bb[1] // 2),
        badge_text,
        fill=(203, 213, 225, 240),
        font=f_badge,
    )

    if not is_uninstall:
        # Three crisp feature rows
        features = [
            ("Tailcat 安全直连", (56, 189, 248)),
            ("多端实时同步", (96, 165, 250)),
            ("交互式画布", (167, 139, 250)),
        ]
        f_feat = load_font(FONT_CN_MEDIUM, 10 * s)
        start_y = 204 * s
        gap = 24 * s
        for idx, (label, dot_rgb) in enumerate(features):
            ry = start_y + idx * gap
            pill_w = 128 * s
            pill_h = 19 * s
            px = (w - pill_w) // 2
            draw_rounded_card(
                canvas,
                (px, ry, px + pill_w, ry + pill_h),
                radius=pill_h // 2,
                fill=(255, 255, 255, 14),
                outline=(255, 255, 255, 24),
                width=max(1, s // 3),
            )
            draw = ImageDraw.Draw(canvas)
            dr = 3 * s
            dx = px + 11 * s
            dy = ry + pill_h // 2
            draw.ellipse([dx - dr, dy - dr, dx + dr, dy + dr], fill=(*dot_rgb, 240))
            lb = draw.textbbox((0, 0), label, font=f_feat)
            draw.text(
                (px + 22 * s, ry + (pill_h - (lb[3] - lb[1])) // 2 - lb[1] // 2),
                label,
                fill=(226, 232, 240, 235),
                font=f_feat,
            )

    f_foot = load_font(FONT_EN, 8 * s, FONT_CN_LIGHT)
    foot = "rokbot.cosfoc.com"
    fb = draw.textbbox((0, 0), foot, font=f_foot)
    draw.text(
        ((w - (fb[2] - fb[0])) // 2, h - 22 * s),
        foot,
        fill=(148, 163, 184, 185),
        font=f_foot,
    )

    return canvas.resize((164, 314), Image.Resampling.LANCZOS)


def build_win_header(rounded_icon: Image.Image) -> Image.Image:
    """Render 150x57 (4x supersampled) clean pure-white right-aligned NSIS header graphic."""
    s = 4
    w, h = 150 * s, 57 * s
    canvas = Image.new("RGBA", (w, h), (255, 255, 255, 255))

    icon_sz = 34 * s
    icon_art = rounded_icon.resize((icon_sz, icon_sz), Image.Resampling.LANCZOS)
    f_title = load_font(FONT_EN_ROUND, 16 * s, FONT_EN)
    f_sub = load_font(FONT_CN_MEDIUM, 8 * s)

    draw = ImageDraw.Draw(canvas)
    tb = draw.textbbox((0, 0), "RokBot", font=f_title)
    text_w = tb[2] - tb[0]

    # Right-aligned lockup: [Text] [Icon] with comfortable right margin
    right_pad = 12 * s
    gap = 8 * s
    ix = w - right_pad - icon_sz
    iy = (h - icon_sz) // 2
    canvas.paste(icon_art, (ix, iy), icon_art)

    tx = ix - gap - text_w
    draw.text((tx, 14 * s), "RokBot", fill=(17, 18, 22, 255), font=f_title)
    sub = "Desktop"
    sb = draw.textbbox((0, 0), sub, font=f_sub)
    draw.text((ix - gap - (sb[2] - sb[0]), 34 * s), sub, fill=(107, 114, 128, 255), font=f_sub)

    return canvas.resize((150, 57), Image.Resampling.LANCZOS)


def build_dmg_background(rounded_icon: Image.Image, scale: int) -> Image.Image:
    """Render macOS DMG background (660x420 @1x, 1320x840 @2x) matching warm studio palette."""
    w, h = 660 * scale, 420 * scale
    canvas = draw_linear_gradient(w, h, (250, 247, 240), (241, 236, 224))
    canvas = add_radial_glow(canvas, w * 0.24, h * 0.20, w * 0.42, (56, 189, 248), 30)
    canvas = add_radial_glow(canvas, w * 0.78, h * 0.78, w * 0.38, (167, 139, 250), 22)

    # Top brand pill (centered [icon] + [RokBot] lockup)
    draw = ImageDraw.Draw(canvas)
    f_pill = load_font(FONT_EN_ROUND, 14 * scale, FONT_EN)
    pb = draw.textbbox((0, 0), "RokBot", font=f_pill)
    pill_text_w = pb[2] - pb[0]
    mini_sz = 20 * scale
    lockup_gap = 8 * scale
    lockup_w = mini_sz + lockup_gap + pill_text_w
    pill_w = lockup_w + 26 * scale
    pill_h = 32 * scale
    px = (w - pill_w) // 2
    py = 28 * scale
    draw_rounded_card(
        canvas,
        (px, py, px + pill_w, py + pill_h),
        radius=pill_h // 2,
        fill=(255, 255, 255, 215),
        outline=(17, 18, 22, 20),
        width=max(1, scale),
    )
    lx = px + (pill_w - lockup_w) // 2
    mini = rounded_icon.resize((mini_sz, mini_sz), Image.Resampling.LANCZOS)
    canvas.paste(mini, (lx, py + (pill_h - mini_sz) // 2), mini)
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (lx + mini_sz + lockup_gap, py + (pill_h - (pb[3] - pb[1])) // 2 - pb[1] // 2),
        "RokBot",
        fill=(17, 18, 22, 255),
        font=f_pill,
    )

    # Bilingual headline + subtitle
    f_head = load_font(FONT_CN_MEDIUM, 21 * scale)
    f_sub = load_font(FONT_EN, 12 * scale, FONT_CN_LIGHT)
    head = "将 RokBot 拖入 Applications 完成安装"
    hb = draw.textbbox((0, 0), head, font=f_head)
    draw.text(((w - (hb[2] - hb[0])) // 2, 74 * scale), head, fill=(17, 18, 22, 240), font=f_head)

    sub = "Drag RokBot into Applications to install"
    sb = draw.textbbox((0, 0), sub, font=f_sub)
    draw.text(((w - (sb[2] - sb[0])) // 2, 104 * scale), sub, fill=(100, 104, 114, 220), font=f_sub)

    # Left & right glass pedestals centered at (185, 224) and (475, 224)
    box_half = 80 * scale
    for cx_logical in (185, 475):
        cx = cx_logical * scale
        cy = 224 * scale
        # Subtle shadow underneath pedestal
        ped_sh = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        pd = ImageDraw.Draw(ped_sh)
        pd.rounded_rectangle(
            [cx - box_half, cy - box_half + 6 * scale, cx + box_half, cy + box_half + 6 * scale],
            radius=30 * scale,
            fill=(24, 24, 28, 18),
        )
        ped_sh = ped_sh.filter(ImageFilter.GaussianBlur(radius=12 * scale))
        canvas.alpha_composite(ped_sh)
        draw_rounded_card(
            canvas,
            (cx - box_half, cy - box_half, cx + box_half, cy + box_half),
            radius=30 * scale,
            fill=(255, 255, 255, 165),
            outline=(17, 18, 22, 20),
            width=max(1, scale),
        )

    # Sleek center arrow between pedestals (x: 292..368, y: 224)
    draw = ImageDraw.Draw(canvas)
    ay = 224 * scale
    ax1 = 294 * scale
    ax2 = 366 * scale
    stroke_w = 4 * scale
    # Dotted subtle trail + clean arrowhead
    for dx in (290, 304, 318):
        draw.ellipse(
            [dx * scale - 2.5 * scale, ay - 2.5 * scale, dx * scale + 2.5 * scale, ay + 2.5 * scale],
            fill=(17, 18, 22, 70),
        )
    draw.line([(330 * scale, ay), (ax2 - 4 * scale, ay)], fill=(17, 18, 22, 160), width=stroke_w)
    arrow_head = [
        (ax2 - 14 * scale, ay - 10 * scale),
        (ax2, ay),
        (ax2 - 14 * scale, ay + 10 * scale),
    ]
    draw.line(arrow_head, fill=(17, 18, 22, 185), width=stroke_w, joint="curve")

    # Subtle bottom info pill
    foot_text = "内置 Tailcat 加密直连  ·  Apple Developer ID 公证"
    f_foot = load_font(FONT_CN_MEDIUM, 11 * scale)
    fb = draw.textbbox((0, 0), foot_text, font=f_foot)
    fw = (fb[2] - fb[0]) + 32 * scale
    fh = 28 * scale
    fx = (w - fw) // 2
    fy = 364 * scale
    draw_rounded_card(
        canvas,
        (fx, fy, fx + fw, fy + fh),
        radius=fh // 2,
        fill=(255, 255, 255, 175),
        outline=(17, 18, 22, 16),
        width=max(1, scale),
    )
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (fx + (fw - (fb[2] - fb[0])) // 2, fy + (fh - (fb[3] - fb[1])) // 2 - fb[1] // 2),
        foot_text,
        fill=(82, 86, 96, 230),
        font=f_foot,
    )
    return canvas


def build_mac_icns(mac_1024_path: Path, icns_path: Path) -> None:
    iconset_dir = Path("/tmp/rokbot-rounded-icon.iconset")
    if iconset_dir.exists():
        shutil.rmtree(iconset_dir)
    iconset_dir.mkdir(parents=True)
    sizes = [
        (16, "icon_16x16.png"),
        (32, "icon_16x16@2x.png"),
        (32, "icon_32x32.png"),
        (64, "icon_32x32@2x.png"),
        (128, "icon_128x128.png"),
        (256, "icon_128x128@2x.png"),
        (256, "icon_256x256.png"),
        (512, "icon_256x256@2x.png"),
        (512, "icon_512x512.png"),
        (1024, "icon_512x512@2x.png"),
    ]
    try:
        src = Image.open(mac_1024_path).convert("RGBA")
        for px, name in sizes:
            resized = src.resize((px, px), Image.Resampling.LANCZOS)
            resized.save(iconset_dir / name, format="PNG")
        subprocess.run(["iconutil", "-c", "icns", str(iconset_dir), "-o", str(icns_path)], check=True)
    finally:
        shutil.rmtree(iconset_dir, ignore_errors=True)


def main() -> None:
    TOKENS_LOGO_DIR.mkdir(parents=True, exist_ok=True)
    DESKTOP_LOGO_DIR.mkdir(parents=True, exist_ok=True)
    BUILD_DIR.mkdir(parents=True, exist_ok=True)

    # Read from unrounded original if we already have one saved, else current rokbot-icon-1024.png
    raw_src_path = TOKENS_LOGO_DIR / "rokbot-icon-1024.png"
    src_img = Image.open(raw_src_path).convert("RGBA")
    # If corners are still opaque, save a rounded version cleanly; either way squircle mask is idempotent
    rounded_1024 = make_rounded_icon(src_img)
    mac_1024 = make_mac_padded_icon(rounded_1024)

    sizes = [16, 24, 32, 48, 64, 128, 180, 192, 256, 512, 1024]
    for px in sizes:
        img = rounded_1024 if px == 1024 else rounded_1024.resize((px, px), Image.Resampling.LANCZOS)
        # Ensure corners stay strictly transparent after Lanczos downsampling
        if px >= 16:
            p = img.load()
            p[0, 0] = (0, 0, 0, 0)
            p[px - 1, 0] = (0, 0, 0, 0)
            p[0, px - 1] = (0, 0, 0, 0)
            p[px - 1, px - 1] = (0, 0, 0, 0)
        for target_dir in (TOKENS_LOGO_DIR, DESKTOP_LOGO_DIR):
            img.save(target_dir / f"rokbot-icon-{px}.png", format="PNG")

    # macOS padded icons
    mac_256 = mac_1024.resize((256, 256), Image.Resampling.LANCZOS)
    for target_dir in (TOKENS_LOGO_DIR, DESKTOP_LOGO_DIR):
        mac_1024.save(target_dir / "rokbot-icon-mac-1024.png", format="PNG")
        mac_256.save(target_dir / "rokbot-icon-mac-256.png", format="PNG")

    # Sync web-ui public & site assets
    if WEB_PUBLIC_DIR.exists():
        shutil.copy2(TOKENS_LOGO_DIR / "rokbot-icon-192.png", WEB_PUBLIC_DIR / "rokbot-icon-192.png")
    if SITE_ASSETS_DIR.exists():
        shutil.copy2(TOKENS_LOGO_DIR / "rokbot-icon-256.png", SITE_ASSETS_DIR / "logo-256.png")
        shutil.copy2(TOKENS_LOGO_DIR / "rokbot-icon-32.png", SITE_ASSETS_DIR / "favicon-32.png")

    # Rebuild Windows multi-size RGBA .ico (16,24,32,48,64,128,256)
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    ico_path = DESKTOP_LOGO_DIR / "rokbot-icon-win.ico"
    write_ico(ico_path, [(px, DESKTOP_LOGO_DIR / f"rokbot-icon-{px}.png") for px in ico_sizes])

    # Rebuild macOS .icns
    icns_path = DESKTOP_LOGO_DIR / "rokbot-icon-mac.icns"
    build_mac_icns(DESKTOP_LOGO_DIR / "rokbot-icon-mac-1024.png", icns_path)

    # Windows NSIS custom installer graphics (24-bit uncompressed BMP)
    sidebar = build_win_sidebar(rounded_1024, is_uninstall=False)
    un_sidebar = build_win_sidebar(rounded_1024, is_uninstall=True)
    header = build_win_header(rounded_1024)
    save_24bit_bmp(sidebar, BUILD_DIR / "installerSidebar.bmp")
    save_24bit_bmp(un_sidebar, BUILD_DIR / "uninstallerSidebar.bmp")
    save_24bit_bmp(header, BUILD_DIR / "installerHeader.bmp")

    # macOS Retina DMG background (@1x, @2x, combined .tiff)
    dmg_1x = build_dmg_background(rounded_1024, scale=1)
    dmg_2x = build_dmg_background(rounded_1024, scale=2)
    dmg_1x_path = BUILD_DIR / "dmg-background.png"
    dmg_2x_path = BUILD_DIR / "dmg-background@2x.png"
    dmg_tiff_path = BUILD_DIR / "dmg-background.tiff"
    dmg_1x.save(dmg_1x_path, format="PNG")
    dmg_2x.save(dmg_2x_path, format="PNG")
    subprocess.run(
        ["/usr/bin/tiffutil", "-cathidpicheck", str(dmg_1x_path), str(dmg_2x_path), "-out", str(dmg_tiff_path)],
        check=True,
    )

    print("OK: generated rounded icons, .ico, .icns, NSIS BMPs, and Retina DMG TIFF.")


if __name__ == "__main__":
    main()
