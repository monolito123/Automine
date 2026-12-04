#!/usr/bin/env python3
"""Gera src/pdf/assets.generated.ts: fontes da marca prontas para embutir no PDF e o logo em operadores PDF.

Só precisa rodar quando mudar a fonte ou o logo (o arquivo gerado fica no repositório). Requer fontTools e brotli:

    pip install fonttools brotli
    python scripts/build-assets.py

As fontes do site são variáveis (eixo de peso) e vêm em WOFF2; aqui viram TrueType estáticas (peso fixo), só com os
caracteres da codificação WinAnsi (português completo), sem dicas de renderização e sem tabelas de layout.
"""
from __future__ import annotations

import base64
import io
import re
import sys
import zlib
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ASSETS = ROOT / "assets"
OUT = ROOT / "src" / "pdf" / "assets.generated.ts"

FONTS = {
    # chave: (arquivo, peso, nome PostScript)
    "regular": ("manrope-latin.woff2", 400, "Manrope-Regular"),
    "bold": ("manrope-latin.woff2", 700, "Manrope-Bold"),
    "display": ("unbounded-latin.woff2", 700, "Unbounded-Bold"),
}


def winansi_chars() -> dict[int, str]:
    out = {}
    for code in range(32, 256):
        try:
            out[code] = bytes([code]).decode("cp1252")
        except UnicodeDecodeError:
            continue
    out[0xA0] = " "
    out[0xAD] = "­"
    return out


def build_font(key: str, filename: str, weight: int, ps_name: str) -> str:
    font = TTFont(ASSETS / filename)
    font = instancer.instantiateVariableFont(font, {"wght": weight}, inplace=False)
    chars = winansi_chars()
    opts = subset.Options()
    opts.layout_features = []
    opts.hinting = False
    opts.notdef_outline = True
    opts.name_IDs = [0, 1, 2, 3, 4, 5, 6]
    opts.drop_tables += ["GSUB", "GPOS", "GDEF", "STAT", "MVAR", "HVAR", "gasp", "prep", "fpgm", "cvt "]
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=[ord(c) for c in chars.values()])
    sub.subset(font)
    font["name"].setName(ps_name, 6, 3, 1, 0x409)
    font.flavor = None  # o original é WOFF2; o PDF precisa do TrueType puro
    buf = io.BytesIO()
    font.save(buf)
    raw = buf.getvalue()
    font = TTFont(io.BytesIO(raw))
    upm = font["head"].unitsPerEm
    cmap = font.getBestCmap()
    hmtx = font["hmtx"].metrics
    scale = 1000 / upm
    widths, supported = [], []
    for code in range(32, 256):
        ch = chars.get(code)
        glyph = cmap.get(ord(ch)) if ch else None
        if code == 0xA0:
            glyph = cmap.get(0xA0) or cmap.get(0x20)
        if code == 0xAD:
            glyph = cmap.get(0xAD) or cmap.get(0x2D)
        if glyph is None:
            widths.append(0)
            supported.append("0")
        else:
            widths.append(round(hmtx[glyph][0] * scale))
            supported.append("1")
    os2, head, hhea = font["OS/2"], font["head"], font["hhea"]
    bbox = [round(v * scale) for v in (head.xMin, head.yMin, head.xMax, head.yMax)]
    ascent = round(hhea.ascent * scale)
    descent = round(hhea.descent * scale)
    cap = round(getattr(os2, "sCapHeight", 0) * scale) or round(ascent * 0.7)
    stem = 80 if weight < 600 else 140
    data = base64.b64encode(zlib.compress(raw, 9)).decode()
    return (
        f"  {key}: {{\n"
        f"    name: {ps_name!r},\n"
        f"    widths: {widths},\n"
        f"    supported: {''.join(supported)!r},\n"
        f"    ascent: {ascent}, descent: {descent}, capHeight: {cap}, bbox: {bbox}, stemV: {stem},\n"
        f"    length1: {len(raw)},\n"
        f"    file: {data!r},\n"
        f"  }},\n"
    ).replace("'", '"')


# ------------------------------------------------------------------- logo SVG → operadores PDF

NUM = re.compile(r"-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?")


def fmt(v: float) -> str:
    s = f"{v:.1f}"
    return s[:-2] if s.endswith(".0") else s


def color(hex_color: str) -> str:
    h = hex_color.lstrip("#")
    r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return f"{r:.3f} {g:.3f} {b:.3f} rg".replace("0.000", "0").replace("1.000", "1")


def path_ops(d: str) -> str:
    tokens = re.findall(r"[MLHVQCZmlhvqcz]|" + NUM.pattern, d)
    ops: list[str] = []
    x = y = sx = sy = 0.0
    cmd = None
    i = 0

    def num() -> float:
        nonlocal i
        v = float(tokens[i])
        i += 1
        return v

    while i < len(tokens):
        t = tokens[i]
        if re.fullmatch(r"[A-Za-z]", t):
            cmd = t
            i += 1
            if cmd in "Zz":
                ops.append("h")
                x, y = sx, sy
                continue
        rel = cmd.islower()
        c = cmd.upper()
        if c == "M":
            nx, ny = num(), num()
            x, y = (x + nx, y + ny) if rel else (nx, ny)
            sx, sy = x, y
            ops.append(f"{fmt(x)} {fmt(y)} m")
            cmd = "l" if rel else "L"
        elif c == "L":
            nx, ny = num(), num()
            x, y = (x + nx, y + ny) if rel else (nx, ny)
            ops.append(f"{fmt(x)} {fmt(y)} l")
        elif c == "H":
            nx = num()
            x = x + nx if rel else nx
            ops.append(f"{fmt(x)} {fmt(y)} l")
        elif c == "V":
            ny = num()
            y = y + ny if rel else ny
            ops.append(f"{fmt(x)} {fmt(y)} l")
        elif c == "Q":
            qx, qy, nx, ny = num(), num(), num(), num()
            if rel:
                qx, qy, nx, ny = x + qx, y + qy, x + nx, y + ny
            c1 = (x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y))
            c2 = (nx + 2 / 3 * (qx - nx), ny + 2 / 3 * (qy - ny))
            ops.append(f"{fmt(c1[0])} {fmt(c1[1])} {fmt(c2[0])} {fmt(c2[1])} {fmt(nx)} {fmt(ny)} c")
            x, y = nx, ny
        elif c == "C":
            vals = [num() for _ in range(6)]
            if rel:
                vals = [vals[k] + (x if k % 2 == 0 else y) for k in range(6)]
            ops.append(" ".join(fmt(v) for v in vals) + " c")
            x, y = vals[4], vals[5]
        else:
            raise ValueError(f"comando SVG não suportado: {cmd}")
    return "\n".join(ops)


def build_logo() -> str:
    svg = (ASSETS / "logo.svg").read_text()
    vb = [float(v) for v in re.search(r'viewBox="([^"]+)"', svg).group(1).split()]
    parts = []
    for tag in re.finditer(r"<(polygon|path)\b([^>]*)/?>", svg):
        attrs = dict(re.findall(r'(\w+)="([^"]*)"', tag.group(2)))
        fill = color(attrs.get("fill", "#000000"))
        if tag.group(1) == "polygon":
            pts = [float(v) for v in NUM.findall(attrs["points"])]
            seg = [f"{fmt(pts[0])} {fmt(pts[1])} m"] + [f"{fmt(pts[k])} {fmt(pts[k + 1])} l" for k in range(2, len(pts), 2)]
            body = "\n".join(seg) + "\nh"
        else:
            body = path_ops(attrs["d"])
        parts.append(f"{fill}\n{body}\nf")
    ops = "\n".join(parts)
    return f"export const LOGO = {{ viewBox: {vb}, ops: {ops!r} }};\n".replace("'", "`")


def main() -> int:
    if not (ASSETS / "manrope-latin.woff2").exists():
        print(f"fontes não encontradas em {ASSETS}", file=sys.stderr)
        return 1
    out = ["// Gerado por scripts/build-assets.py — não edite à mão.\n",
           "// Fontes Manrope e Unbounded (SIL Open Font License, textos em assets/OFL-*.txt).\n\n",
           "export interface FontData {\n  name: string;\n  widths: number[];\n  supported: string;\n  ascent: number;\n"
           "  descent: number;\n  capHeight: number;\n  bbox: number[];\n  stemV: number;\n  length1: number;\n  file: string;\n}\n\n",
           "export const FONTS: Record<\"regular\" | \"bold\" | \"display\", FontData> = {\n"]
    for key, (filename, weight, ps) in FONTS.items():
        out.append(build_font(key, filename, weight, ps))
    out.append("};\n\n")
    out.append(build_logo())
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("".join(out))
    print(f"gerado {OUT.relative_to(ROOT)} ({OUT.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
