"""Generate Windows 98 pixel-art extension icons (icons/icon{16,32,48,128}.png).

Uses exact integer scaling from the 16x16 grid matching the inline SVG logo in
popup/popup.html so every icon size stays razor-sharp without anti-aliasing.

Usage: python tools/make_icons.py
"""
import os
import struct
import zlib

PALETTE = {
    'T': (0, 128, 128, 255),    # Win98 teal background
    'W': (255, 255, 255, 255),  # white highlight / sclera
    'K': (0, 0, 0, 255),        # black border / pupil / slash backing
    'N': (0, 0, 128, 255),      # navy iris
    'C': (0, 255, 255, 255),    # cyan eye glint
    'R': (255, 0, 0, 255),      # red diagonal slash
}


def build_grid():
    """Compose the exact same layers as the SVG in popup/popup.html."""
    px = [['T'] * 16 for _ in range(16)]

    def rect(x, y, w, h, ch):
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                px[yy][xx] = ch

    # Outer 1px raised bevel frame
    rect(0, 0, 15, 1, 'W')
    rect(0, 0, 1, 15, 'W')
    rect(0, 15, 16, 1, 'K')
    rect(15, 0, 1, 16, 'K')

    # Eye outline
    rect(4, 4, 8, 1, 'K')
    rect(2, 5, 2, 1, 'K')
    rect(12, 5, 2, 1, 'K')
    rect(1, 6, 1, 4, 'K')
    rect(14, 6, 1, 4, 'K')
    rect(2, 10, 2, 1, 'K')
    rect(12, 10, 2, 1, 'K')
    rect(4, 11, 8, 1, 'K')

    # Eye fill, iris, pupil, and glint
    rect(4, 5, 8, 6, 'W')
    rect(2, 6, 12, 4, 'W')
    rect(6, 6, 4, 4, 'N')
    rect(7, 7, 2, 2, 'K')
    rect(7, 6, 1, 1, 'C')

    # Diagonal slash shadow/backing + crisp red core
    for x, y in ((2, 12), (4, 10), (6, 8), (8, 6), (10, 4), (12, 2)):
        rect(x, y, 2, 2, 'K')
    for i in range(12):
        rect(2 + i, 13 - i, 1, 1, 'R')

    return px


def render(size, grid):
    assert size % 16 == 0, f'Icon size {size} must be a multiple of 16'
    scale = size // 16
    rows = []
    for y in range(16):
        row = bytearray()
        for x in range(16):
            row += bytes(PALETTE[grid[y][x]]) * scale
        line = bytes(row)
        rows.extend([line] * scale)
    return rows


def write_png(path, size, rows):
    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = b''.join(b'\x00' + r for r in rows)
    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(raw, 9))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


if __name__ == '__main__':
    grid = build_grid()
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'icons')
    os.makedirs(out, exist_ok=True)
    for s in (16, 32, 48, 128):
        write_png(os.path.join(out, f'icon{s}.png'), s, render(s, grid))
        print('wrote', f'icon{s}.png')
