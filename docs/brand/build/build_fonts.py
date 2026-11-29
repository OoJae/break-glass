"""Subset and limit the variable fonts for the Break Glass site. Usage: build_fonts.py <src_dir> <out_dir>"""
import sys, os
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools import subset

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)

TEXT_UNI = "U+0020-007E,U+00A0-00FF,U+0131,U+0152-0153,U+2010-2027,U+2030-203A,U+2190-2193,U+2212,U+2264-2265"
STENCIL_UNI = "U+0020-005A,U+00B7,U+2013-2014,U+2026"

jobs = [
    ("BigShouldersDisplay[wght].ttf", "big-shoulders-display.woff2", {"wght": (500, 900)}, TEXT_UNI),
    ("BigShouldersStencilDisplay[wght].ttf", "big-shoulders-stencil.woff2", {"wght": (700, 900)}, STENCIL_UNI),
    ("PublicSans[wght].ttf", "public-sans.woff2", {"wght": (300, 700)}, TEXT_UNI),
    ("MartianMono[wdth,wght].ttf", "martian-mono.woff2", {"wght": (300, 600), "wdth": (87.5, 112.5)}, TEXT_UNI),
]
for name, outname, limits, uni in jobs:
    f = TTFont(os.path.join(src, name))
    f = instancer.instantiateVariableFont(f, limits)
    import io
    buf = io.BytesIO(); f.save(buf); buf.seek(0); f = TTFont(buf)
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.layout_features = ["kern", "liga", "calt", "tnum", "lnum", "case", "ss01", "zero", "frac"]
    opts.name_IDs = ["*"]
    opts.notdef_outline = True
    opts.hinting = False
    opts.desubroutinize = True
    s = subset.Subsetter(opts)
    unicodes = subset.parse_unicodes(uni)
    s.populate(unicodes=unicodes)
    s.subset(f)
    p = os.path.join(out, outname)
    f.flavor = "woff2"
    f.save(p)
    print(outname, os.path.getsize(p))
