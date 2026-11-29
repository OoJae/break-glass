"""A tileable grain PNG (white and black specks, low alpha). Usage: grain.py <out.png> [size] [alpha_max]"""
import sys, zlib, struct, random
out = sys.argv[1]; N = int(sys.argv[2]) if len(sys.argv) > 2 else 180; A = int(sys.argv[3]) if len(sys.argv) > 3 else 22
random.seed(20261129)
rows = []
for y in range(N):
    row = bytearray([0])
    for x in range(N):
        g = random.gauss(0, 1)
        v = 255 if g > 0 else 0
        a = min(255, int(abs(g) * A))
        row += bytes([v, v, v, a])
    rows.append(bytes(row))
raw = b"".join(rows)
def chunk(t, d): return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", N, N, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
open(out, "wb").write(png)
print(out, len(png))
