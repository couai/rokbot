#!/usr/bin/env python3
"""
Synchronize canonical official model/vendor SVG icons from Web/Host into native
Android VectorDrawables and iOS Asset Catalog vector SVG imagesets.

Sources:
  - packages/web-ui/src/components/common/model-brand-icons.tsx (MODEL_BRAND_ICON_SVGS)
  - packages/host/src/server/provider-icons.ts (PROVIDER_ICON_SVGS: cursor, replicate)

Outputs:
  - android/app/src/main/res/drawable/ic_model_brand_<key>.xml (49 files)
  - ios/App/Assets.xcassets/brand-<key>.imageset/{brand-<key>.svg,Contents.json} (49 imagesets)
"""
from __future__ import annotations

import json
import re
import shutil
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
WEB_ICONS_TSX = ROOT / "packages/web-ui/src/components/common/model-brand-icons.tsx"
HOST_ICONS_TS = ROOT / "packages/host/src/server/provider-icons.ts"
ANDROID_DRAWABLE_DIR = ROOT / "android/app/src/main/res/drawable"
IOS_ASSETS_DIR = ROOT / "ios/App/Assets.xcassets"

MONO_KEYS = {
    "openrouter",
    "openai",
    "anthropic",
    "githubcopilot",
    "github",
    "cursor",
    "grok",
    "xai",
    "moonshot",
    "kimi",
    "stepfun",
    "yi",
    "groq",
    "cerebras",
    "ollama",
    "lmstudio",
    "llamacpp",
    "replicate",
}

NAMED_COLORS = {
    "gold": "#FFD700",
    "black": "#000000",
    "white": "#FFFFFF",
    "currentcolor": "#000000",
}

SVG_NS = "http://www.w3.org/2000/svg"


def load_canonical_svgs() -> Dict[str, str]:
    web_src = WEB_ICONS_TSX.read_text(encoding="utf-8")
    m = re.search(
        r"export const MODEL_BRAND_ICON_SVGS: Record<string, string> = (\{[\s\S]*?\n\});",
        web_src,
    )
    if not m:
        raise RuntimeError(f"Could not find MODEL_BRAND_ICON_SVGS in {WEB_ICONS_TSX}")
    web_pairs = re.findall(r'"([a-z0-9_-]+)":\s*"((?:[^"\\]|\\.)*)"', m.group(1))
    icons: Dict[str, str] = {}
    for k, raw in web_pairs:
        if k == "codex":
            # Deduplicate: codex is identical to openai and aliased in native code
            continue
        icons[k] = json.loads(f'"{raw}"')

    host_src = HOST_ICONS_TS.read_text(encoding="utf-8")
    hm = re.search(
        r"export const PROVIDER_ICON_SVGS: Record<string, string> = (\{[\s\S]*?\n\});",
        host_src,
    )
    if not hm:
        raise RuntimeError(f"Could not find PROVIDER_ICON_SVGS in {HOST_ICONS_TS}")
    host_pairs = dict(re.findall(r'"([a-z0-9_-]+)":\s*"((?:[^"\\]|\\.)*)"', hm.group(1)))
    for extra in ("cursor", "replicate"):
        if extra not in host_pairs:
            raise RuntimeError(f"Missing expected icon '{extra}' in {HOST_ICONS_TS}")
        icons[extra] = json.loads(f'"{host_pairs[extra]}"')

    return icons


def local_tag(tag: str) -> str:
    return tag.split("}", 1)[-1]


def parse_viewbox(vb: str) -> Tuple[float, float, float, float]:
    parts = [float(p) for p in re.split(r"[\s,]+", vb.strip()) if p]
    if len(parts) != 4:
        raise ValueError(f"Invalid viewBox: {vb}")
    return parts[0], parts[1], parts[2], parts[3]


def fmt_num(v: float) -> str:
    if abs(v - round(v)) < 1e-6:
        return str(int(round(v)))
    s = f"{v:.4f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def parse_coord(raw: Optional[str], default: float, dim: float, is_user_space: bool) -> float:
    if raw is None or raw.strip() == "":
        return default if is_user_space else default * dim
    s = raw.strip()
    if s.endswith("%"):
        return (float(s[:-1]) / 100.0) * dim
    val = float(s)
    if not is_user_space:
        # Per SVG spec, unitless numbers in objectBoundingBox are fractions [0..1]
        return val * dim
    return val


def parse_offset(raw: Optional[str]) -> float:
    if raw is None or raw.strip() == "":
        return 0.0
    s = raw.strip()
    if s.endswith("%"):
        return max(0.0, min(1.0, float(s[:-1]) / 100.0))
    return max(0.0, min(1.0, float(s)))


def normalize_hex6(raw: Optional[str]) -> str:
    if raw is None or raw.strip() == "":
        return "#000000"
    s = raw.strip()
    lower = s.lower()
    if lower in NAMED_COLORS:
        return NAMED_COLORS[lower]
    if s.startswith("#"):
        h = s[1:]
        if len(h) == 3:
            h = "".join(ch * 2 for ch in h)
        if len(h) == 6 and re.fullmatch(r"[0-9a-fA-F]{6}", h):
            return "#" + h.upper()
    raise ValueError(f"Unsupported SVG color: {raw!r}")


def to_android_argb(raw_color: Optional[str], opacity: Optional[str] = None) -> str:
    hex6 = normalize_hex6(raw_color)[1:]
    alpha_f = 1.0
    if opacity is not None and opacity.strip() != "":
        alpha_f = max(0.0, min(1.0, float(opacity.strip())))
    alpha_i = int(round(alpha_f * 255))
    return f"#{alpha_i:02X}{hex6}"


def xml_escape_attr(val: str) -> str:
    return (
        val.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def circle_to_path(cx: float, cy: float, r: float) -> str:
    x0 = fmt_num(cx - r)
    cy_s = fmt_num(cy)
    r_s = fmt_num(r)
    d_pos = fmt_num(2.0 * r)
    d_neg = fmt_num(-2.0 * r)
    return f"M{x0},{cy_s}a{r_s},{r_s} 0 1,0 {d_pos},0a{r_s},{r_s} 0 1,0 {d_neg},0z"


def ellipse_to_path(cx: float, cy: float, rx: float, ry: float) -> str:
    x0 = fmt_num(cx - rx)
    cy_s = fmt_num(cy)
    rx_s = fmt_num(rx)
    ry_s = fmt_num(ry)
    d_pos = fmt_num(2.0 * rx)
    d_neg = fmt_num(-2.0 * rx)
    return f"M{x0},{cy_s}a{rx_s},{ry_s} 0 1,0 {d_pos},0a{rx_s},{ry_s} 0 1,0 {d_neg},0z"


def convert_to_android_vector(key: str, svg_text: str) -> str:
    root = ET.fromstring(svg_text)
    vb_raw = root.attrib.get("viewBox", "0 0 24 24")
    _vx, _vy, vw, vh = parse_viewbox(vb_raw)

    root_fill = root.attrib.get("fill")
    root_fill_rule = root.attrib.get("fill-rule", "nonzero").lower()

    # Collect linearGradient definitions
    gradients: Dict[str, dict] = {}
    for el in root.iter():
        if local_tag(el.tag) == "linearGradient":
            gid = el.attrib.get("id")
            if not gid:
                continue
            units = el.attrib.get("gradientUnits", "objectBoundingBox")
            is_user = units == "userSpaceOnUse"
            sx = parse_coord(el.attrib.get("x1"), 0.0, vw, is_user)
            sy = parse_coord(el.attrib.get("y1"), 0.0, vh, is_user)
            ex = parse_coord(el.attrib.get("x2"), vw if is_user else 1.0, vw, is_user)
            ey = parse_coord(el.attrib.get("y2"), 0.0, vh, is_user)
            stops: List[Tuple[float, str]] = []
            for child in el:
                if local_tag(child.tag) == "stop":
                    off = parse_offset(child.attrib.get("offset"))
                    col = to_android_argb(
                        child.attrib.get("stop-color"),
                        child.attrib.get("stop-opacity"),
                    )
                    stops.append((off, col))
            if not stops:
                raise ValueError(f"Gradient {gid} in {key} has no stops")
            gradients[gid] = {
                "startX": sx,
                "startY": sy,
                "endX": ex,
                "endY": ey,
                "stops": stops,
            }

    uses_gradient = False
    path_blocks: List[str] = []

    def emit_path(
        d: str,
        fill_attr: Optional[str],
        fill_rule: str,
        fill_opacity: Optional[str],
    ) -> None:
        nonlocal uses_gradient
        fill_val = fill_attr if fill_attr is not None else (root_fill if root_fill is not None else "#000000")
        if fill_val.strip().lower() == "none":
            return

        extra_attrs = []
        if fill_rule == "evenodd":
            extra_attrs.append('android:fillType="evenOdd"')
        if fill_opacity is not None and fill_opacity.strip() != "":
            alpha_val = max(0.0, min(1.0, float(fill_opacity.strip())))
            if abs(alpha_val - 1.0) > 1e-6:
                extra_attrs.append(f'android:fillAlpha="{fmt_num(alpha_val)}"')

        url_match = re.fullmatch(r"url\(#([^)]+)\)", fill_val.strip())
        if url_match:
            gid = url_match.group(1)
            grad = gradients.get(gid)
            if not grad:
                raise ValueError(f"Unknown gradient ref #{gid} in {key}")
            uses_gradient = True
            attrs_str = (" " + " ".join(extra_attrs)) if extra_attrs else ""
            lines = [
                f'    <path android:pathData="{xml_escape_attr(d)}"{attrs_str}>',
                '        <aapt:attr name="android:fillColor">',
                "            <gradient",
                '                android:type="linear"',
                f'                android:startX="{fmt_num(grad["startX"])}"',
                f'                android:startY="{fmt_num(grad["startY"])}"',
                f'                android:endX="{fmt_num(grad["endX"])}"',
                f'                android:endY="{fmt_num(grad["endY"])}">',
            ]
            for off, col in grad["stops"]:
                lines.append(
                    f'                <item android:offset="{fmt_num(off)}" android:color="{col}"/>'
                )
            lines.extend(
                [
                    "            </gradient>",
                    "        </aapt:attr>",
                    "    </path>",
                ]
            )
            path_blocks.append("\n".join(lines))
        else:
            argb = to_android_argb(fill_val, None)
            attrs_str = (" " + " ".join(extra_attrs)) if extra_attrs else ""
            path_blocks.append(
                f'    <path android:pathData="{xml_escape_attr(d)}" android:fillColor="{argb}"{attrs_str}/>'
            )

    for el in root:
        tag = local_tag(el.tag)
        if tag == "defs":
            continue
        if tag == "path":
            d = el.attrib.get("d", "").strip()
            if not d:
                continue
            fr = el.attrib.get("fill-rule", root_fill_rule).lower()
            emit_path(d, el.attrib.get("fill"), fr, el.attrib.get("fill-opacity"))
        elif tag == "circle":
            cx = float(el.attrib.get("cx", "0"))
            cy = float(el.attrib.get("cy", "0"))
            r = float(el.attrib.get("r", "0"))
            emit_path(circle_to_path(cx, cy, r), el.attrib.get("fill"), "nonzero", el.attrib.get("fill-opacity"))
        elif tag == "ellipse":
            cx = float(el.attrib.get("cx", "0"))
            cy = float(el.attrib.get("cy", "0"))
            rx = float(el.attrib.get("rx", "0"))
            ry = float(el.attrib.get("ry", "0"))
            emit_path(ellipse_to_path(cx, cy, rx, ry), el.attrib.get("fill"), "nonzero", el.attrib.get("fill-opacity"))
        else:
            raise ValueError(f"Unsupported SVG element <{tag}> in {key}")

    ns_aapt = '\n    xmlns:aapt="http://schemas.android.com/aapt"' if uses_gradient else ""
    header = (
        f'<vector xmlns:android="http://schemas.android.com/apk/res/android"{ns_aapt}\n'
        f'    android:width="24dp"\n'
        f'    android:height="24dp"\n'
        f'    android:viewportWidth="{fmt_num(vw)}"\n'
        f'    android:viewportHeight="{fmt_num(vh)}">'
    )
    body = "\n".join(path_blocks)
    return f"{header}\n{body}\n</vector>\n"


def convert_to_ios_svg(key: str, svg_text: str) -> str:
    vb_m = re.search(r'viewBox="([^"]+)"', svg_text)
    _vx, _vy, vw, vh = parse_viewbox(vb_m.group(1) if vb_m else "0 0 24 24")
    w_s = fmt_num(vw)
    h_s = fmt_num(vh)

    out = svg_text.strip()
    out = re.sub(r'\s+width="[^"]*"', f' width="{w_s}"', out, count=1)
    out = re.sub(r'\s+height="[^"]*"', f' height="{h_s}"', out, count=1)
    out = re.sub(r'\s+style="[^"]*"', "", out, count=1)
    out = out.replace('fill="currentColor"', 'fill="#000000"')
    out = out.replace('fill="gold"', 'fill="#FFD700"')
    # Sanity check XML parses cleanly
    ET.fromstring(out)
    return out + "\n"


def main() -> None:
    icons = load_canonical_svgs()
    ANDROID_DRAWABLE_DIR.mkdir(parents=True, exist_ok=True)
    IOS_ASSETS_DIR.mkdir(parents=True, exist_ok=True)

    # Clean stale generated files if any
    for old_xml in ANDROID_DRAWABLE_DIR.glob("ic_model_brand_*.xml"):
        old_xml.unlink()
    for old_set in IOS_ASSETS_DIR.glob("brand-*.imageset"):
        shutil.rmtree(old_set)

    keys = sorted(icons.keys())
    for key in keys:
        svg = icons[key]

        # Android VectorDrawable
        android_xml = convert_to_android_vector(key, svg)
        # Validate well-formed XML
        ET.fromstring(android_xml)
        xml_path = ANDROID_DRAWABLE_DIR / f"ic_model_brand_{key}.xml"
        xml_path.write_text(android_xml, encoding="utf-8")

        # iOS Asset Catalog imageset
        ios_svg = convert_to_ios_svg(key, svg)
        imageset_dir = IOS_ASSETS_DIR / f"brand-{key}.imageset"
        imageset_dir.mkdir(parents=True, exist_ok=True)
        svg_filename = f"brand-{key}.svg"
        (imageset_dir / svg_filename).write_text(ios_svg, encoding="utf-8")
        rendering = "template" if key in MONO_KEYS else "original"
        contents = {
            "images": [
                {
                    "filename": svg_filename,
                    "idiom": "universal",
                }
            ],
            "info": {
                "author": "xcode",
                "version": 1,
            },
            "properties": {
                "preserves-vector-representation": True,
                "template-rendering-intent": rendering,
            },
        }
        (imageset_dir / "Contents.json").write_text(
            json.dumps(contents, indent=2) + "\n",
            encoding="utf-8",
        )

    mono_count = sum(1 for k in keys if k in MONO_KEYS)
    color_count = len(keys) - mono_count
    print(f"Generated {len(keys)} official brand icons ({mono_count} mono, {color_count} full-color).")
    print(f"  Android drawables: {ANDROID_DRAWABLE_DIR}/ic_model_brand_*.xml")
    print(f"  iOS imagesets:     {IOS_ASSETS_DIR}/brand-*.imageset/")


if __name__ == "__main__":
    main()
