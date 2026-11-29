"""Brand SVGs for Break Glass: glyph, favicon, wordmark and lockups.
Usage: build_brand.py <BigShouldersDisplay[wght].ttf> <out_dir>
The wordmark is Big Shoulders Display at wght 800, converted to paths (HarfBuzz for advances, fontTools for outlines)."""
import sys, os, json, subprocess, io, math
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

font_path, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
RED, NIGHT, PAPER, GLASS, GRAPHITE = "#D7261E", "#0E0F11", "#F3EFE6", "#A9C7CB", "#8B9097"

def r(v):
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s

# ---------- glyph: a square red frame, a dark recess, a pane split by one crack ----------
def offset_polyline(pts, d):
    """Offset an open polyline by d (positive = left of travel direction), miter joins."""
    res = []
    n = len(pts)
    def normal(a, b):
        dx, dy = b[0]-a[0], b[1]-a[1]; L = math.hypot(dx, dy)
        return (-dy/L, dx/L)
    for i in range(n):
        if i == 0:
            nx, ny = normal(pts[0], pts[1]); res.append((pts[0][0]+nx*d, pts[0][1]+ny*d))
        elif i == n-1:
            nx, ny = normal(pts[-2], pts[-1]); res.append((pts[-1][0]+nx*d, pts[-1][1]+ny*d))
        else:
            n1 = normal(pts[i-1], pts[i]); n2 = normal(pts[i], pts[i+1])
            mx, my = n1[0]+n2[0], n1[1]+n2[1]; ml = math.hypot(mx, my); mx, my = mx/ml, my/ml
            cos = mx*n1[0] + my*n1[1]
            res.append((pts[i][0]+mx*d/cos, pts[i][1]+my*d/cos))
    return res

def extend_to_y(p_from, p_to, y):
    """Point on the line through p_from->p_to at the given y."""
    (x1, y1), (x2, y2) = p_from, p_to
    t = (y - y1) / (y2 - y1)
    return (x1 + (x2-x1)*t, y)

def glyph_svg(size_label, frame=6.0, gap=2.6, rx=6.0, crack=None, shift=(0.5, 0.6), title="Break Glass"):
    S = 32.0
    inner0, inner1 = frame, S - frame
    crack = crack or [(24, 2), (19.2, 12.2), (20.4, 14.4), (14.6, 21.6), (15.4, 23.6), (12.4, 30)]
    left = offset_polyline(crack, gap/2)    # travel is downward: left normal points to +x... check below
    right = offset_polyline(crack, -gap/2)
    # Make sure 'west' is the side with smaller x at the middle vertex.
    if left[1][0] > right[1][0]:
        left, right = right, left
    def clip_ends(poly):
        p = list(poly)
        p[0] = extend_to_y(p[1], p[0], inner0)
        p[-1] = extend_to_y(p[-2], p[-1], inner1)
        return p
    west, east = clip_ends(left), clip_ends(right)
    west_poly = [(inner0, inner0)] + west + [(inner0, inner1)]
    east_poly = [(inner1, inner0)] + east + [(inner1, inner1)]
    # The east shard has dropped a little: shift it, then keep it inside the recess.
    east_poly = [(min(max(x + shift[0], inner0), inner1), min(max(y + shift[1], inner0), inner1)) for x, y in east_poly]
    def pts(poly): return " ".join(f"{r(x)},{r(y)}" for x, y in poly)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="{title}">'
            f'<title>{title}</title>'
            f'<rect width="32" height="32" rx="{r(rx)}" fill="{RED}"/>'
            f'<rect x="{r(inner0)}" y="{r(inner0)}" width="{r(inner1-inner0)}" height="{r(inner1-inner0)}" fill="{NIGHT}"/>'
            f'<polygon points="{pts(west_poly)}" fill="{GLASS}"/>'
            f'<polygon points="{pts(east_poly)}" fill="{GLASS}"/>'
            f'</svg>\n')

glyph = glyph_svg("glyph")
favicon = glyph_svg("favicon", frame=5.0, gap=3.2, rx=5.0, shift=(0.4, 0.5),
                    crack=[(24.6, 1), (19.4, 12.0), (20.8, 14.4), (14.4, 21.8), (15.4, 24.0), (12.0, 31)])
open(os.path.join(out, "glyph.svg"), "w").write(glyph)
open(os.path.join(out, "favicon-brand.svg"), "w").write(favicon)

# ---------- wordmark ----------
f = TTFont(font_path)
f = instancer.instantiateVariableFont(f, {"wght": 800})
buf = io.BytesIO(); f.save(buf); buf.seek(0); f = TTFont(buf)
upem = f["head"].unitsPerEm
gs = f.getGlyphSet()
os2 = f["OS/2"]
cap = os2.sCapHeight
shaped = json.loads(subprocess.check_output([
    "hb-shape", font_path, "BREAK GLASS", "--variations=wght=800", "--output-format=json"]))

def word_paths(track_units):
    x = 0.0; parts = []
    for i, g in enumerate(shaped):
        pen = SVGPathPen(gs)
        tp = TransformPen(pen, (1, 0, 0, -1, x + g["dx"], cap - g["dy"]))   # y down, baseline at cap height
        gs[g["g"]].draw(tp)
        d = pen.getCommands()
        if d: parts.append(d)
        x += g["ax"] + (track_units if i < len(shaped) - 1 else 0)
    return " ".join(parts), x

track = 0.02 * upem
d, width = word_paths(track)
# Round the path numbers to keep the file small.
import re
d = re.sub(r"-?\d+\.\d+", lambda m: r(float(m.group())), d)

def wordmark_svg(color, title="Break Glass"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {r(width)} {cap}" role="img" aria-label="{title}">'
            f'<title>{title}</title><path fill="{color}" d="{d}"/></svg>\n')

def lockup_svg(color, title="Break Glass"):
    # glyph height = 1.36 x cap height; gap = 0.42 x glyph height; wordmark vertically centred
    gh = cap * 1.36
    gap = gh * 0.42
    scale = gh / 32.0
    W = gh + gap + width
    wy = (gh - cap) / 2
    inner = glyph.split("</title>", 1)[1].rsplit("</svg>", 1)[0]
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {r(W)} {r(gh)}" role="img" aria-label="{title}">'
            f'<title>{title}</title>'
            f'<g transform="scale({r(scale)})">{inner}</g>'
            f'<path transform="translate({r(gh + gap)} {r(wy)})" fill="{color}" d="{d}"/></svg>\n')

open(os.path.join(out, "logo.svg"), "w").write(lockup_svg(PAPER))
open(os.path.join(out, "logo-on-paper.svg"), "w").write(lockup_svg(NIGHT))
open(os.path.join(out, "wordmark.svg"), "w").write(wordmark_svg(PAPER))
open(os.path.join(out, "wordmark-on-paper.svg"), "w").write(wordmark_svg(NIGHT))
print("upem", upem, "cap", cap, "width", round(width), {n: os.path.getsize(os.path.join(out, n)) for n in os.listdir(out)})
