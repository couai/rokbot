#!/usr/bin/env python3
"""Generate a smooth 1280x800 dark-slate diagonal studio gradient PNG wallpaper.

Uses only Python 3 standard library modules (math, os, struct, sys, zlib) so it
runs cleanly inside minimal container builds with zero third-party dependencies.
"""

from __future__ import annotations

import math
import os
import struct
import sys
import zlib

WIDTH = 1280
HEIGHT = 800
DEFAULT_OUTPUT = "/usr/share/rokbot/wallpaper.png"

# 4x4 Bayer matrix scaled to [-0.5, +0.5) to eliminate 8-bit gradient banding.
_BAYER_4X4 = (
    (-0.46875, 0.03125, -0.34375, 0.15625),
    (0.28125, -0.21875, 0.40625, -0.09375),
    (-0.28125, 0.21875, -0.40625, 0.09375),
    (0.46875, -0.03125, 0.34375, -0.15625),
)


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag)
    crc = zlib.crc32(data, crc) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def _clamp_u8(val: float) -> int:
    if val <= 0.0:
        return 0
    if val >= 255.0:
        return 255
    return int(val + 0.5)


def generate_wallpaper(output_path: str = DEFAULT_OUTPUT, width: int = WIDTH, height: int = HEIGHT) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

    # Pre-allocate raw filtered scanlines: 1 filter byte (0) + 3 bytes (RGB) per pixel.
    stride = 1 + width * 3
    raw = bytearray(stride * height)

    inv_w = 1.0 / max(1, width - 1)
    inv_h = 1.0 / max(1, height - 1)

    # Smooth studio lighting field:
    # - Base dark-slate diagonal sweep (#141c2b -> #222e42 -> #172030)
    # - Curved soft metallic studio ribbon sweeping diagonally from top-left to bottom-right
    # - Subtle crease shadow right alongside the highlight for depth (studio fold feel)
    for y in range(height):
        ny = y * inv_h
        bayer_row = _BAYER_4X4[y & 3]
        row_offset = y * stride
        raw[row_offset] = 0  # PNG filter type 0 (None)

        # Gentle arc offset so the metallic light band feels organic rather than rigidly linear.
        curve = 0.065 * math.sin(ny * math.pi * 1.15 - 0.35)
        vy = 1.0 - (ny - 0.5) ** 2 * 0.25

        idx = row_offset + 1
        for x in range(width):
            nx = x * inv_w

            # Primary diagonal coordinate (top-left to bottom-right)
            diag = 0.62 * nx + 0.38 * ny
            # Signed distance to the studio light ribbon
            dist = (0.72 * nx - 0.68 * ny + curve - 0.02)

            # Soft Gaussian metallic highlight band + subtle adjacent shadow fold
            band = math.exp(-(dist * dist) / 0.055)
            crease = math.exp(-((dist + 0.17) ** 2) / 0.028)

            # Ambient vignette toward outer corners
            vignette = (1.0 - ((nx - 0.5) ** 2 * 0.32)) * vy

            # Base dark-slate tone with cool steel-blue balance
            base_r = 22.0 + 14.0 * (1.0 - diag) + 8.0 * vignette
            base_g = 31.0 + 18.0 * (1.0 - diag) + 10.0 * vignette
            base_b = 46.0 + 24.0 * (1.0 - diag) + 13.0 * vignette

            # Add soft metallic light band and subtle shadow fold
            lum_r = base_r + 36.0 * band - 11.0 * crease
            lum_g = base_g + 42.0 * band - 13.0 * crease
            lum_b = base_b + 50.0 * band - 15.0 * crease

            dither = bayer_row[x & 3]
            raw[idx] = _clamp_u8(lum_r + dither)
            raw[idx + 1] = _clamp_u8(lum_g + dither)
            raw[idx + 2] = _clamp_u8(lum_b + dither)
            idx += 3

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    compressed = zlib.compress(bytes(raw), level=6)

    png_bytes = b"".join(
        (
            b"\x89PNG\r\n\x1a\n",
            _png_chunk(b"IHDR", ihdr),
            _png_chunk(b"IDAT", compressed),
            _png_chunk(b"IEND", b""),
        )
    )

    with open(output_path, "wb") as fh:
        fh.write(png_bytes)


def main() -> int:
    output = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_OUTPUT
    generate_wallpaper(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
