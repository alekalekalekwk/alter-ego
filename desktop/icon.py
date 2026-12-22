"""Ikon app: dua oval yang saling kait, mint buat ChatGPT dan ungu buat Claude."""
import math, struct, sys, zlib

N, SS = 1024, 3
TILE, MINT, LILAC = (25, 28, 30), (171, 226, 199), (196, 177, 245)
M, R = 100, 185  # jarak tepi dan radius sudut, ngikut grid ikon macOS
COS, SIN = math.cos(math.radians(30)), math.sin(math.radians(30))


def ring(x, y, cx):
    """Garis kapsul miring 30 derajat."""
    dx, dy = x - cx, y - N / 2
    u, v = dx * COS + dy * SIN, -dx * SIN + dy * COS
    return abs(math.hypot(u, max(abs(v) - 85, 0)) - 130) < 24


def color(x, y):
    dx = max(M + R - x, x - (N - M - R), 0)
    dy = max(M + R - y, y - (N - M - R), 0)
    if x < M or x > N - M or y < M or y > N - M or dx * dx + dy * dy > R * R:
        return None
    if ring(x, y, 602):
        return LILAC
    return MINT if ring(x, y, 422) else TILE


rows = []
for y in range(N):
    row = bytearray(b"\0")
    for x in range(N):
        px = [color(x + (i + 0.5) / SS, y + (j + 0.5) / SS) for i in range(SS) for j in range(SS)]
        hit = [p for p in px if p]
        if not hit:
            row += b"\0\0\0\0"
            continue
        row += bytes(sum(p[c] for p in hit) // len(hit) for c in range(3)) + bytes([255 * len(hit) // len(px)])
    rows.append(bytes(row))


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


with open(sys.argv[1], "wb") as f:
    f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", N, N, 8, 6, 0, 0, 0)))
    f.write(chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b""))
