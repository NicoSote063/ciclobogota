"""Genera los íconos de la app (una bicicleta blanca sobre verde)."""
import os
import sys

from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
GREEN = (14, 159, 110, 255)
WHITE = (255, 255, 255, 255)


def bike(draw, cx, cy, s, w):
    """Dibuja una bicicleta centrada en (cx, cy) con escala s."""
    P = lambda x, y: (cx + x * s, cy + y * s)  # noqa: E731
    r = 0.30
    rear, front = P(-0.42, 0.18), P(0.42, 0.18)
    for (x, y) in (rear, front):
        draw.ellipse([x - r * s, y - r * s, x + r * s, y + r * s], outline=WHITE, width=w)
    bb, seat, head = P(-0.02, 0.18), P(-0.16, -0.22), P(0.30, -0.22)
    for a, b in ((rear, bb), (bb, seat), (seat, rear), (seat, head), (bb, head), (head, front)):
        draw.line([a, b], fill=WHITE, width=w, joint="curve")
    draw.line([P(-0.26, -0.30), P(-0.06, -0.30)], fill=WHITE, width=w)   # sillín
    draw.line([P(0.27, -0.36), P(0.44, -0.36)], fill=WHITE, width=w)     # manubrio
    draw.line([head, P(0.27, -0.36)], fill=WHITE, width=w)
    for (x, y) in (rear, front, bb):
        draw.ellipse([x - w * 0.6, y - w * 0.6, x + w * 0.6, y + w * 0.6], fill=WHITE)


def make(size, maskable=False, rounded=True):
    S = 1024
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if maskable:
        d.rectangle([0, 0, S, S], fill=GREEN)
        bike(d, S / 2, S / 2 + 10, 0.40 * S, 30)
    else:
        if rounded:
            d.rounded_rectangle([0, 0, S - 1, S - 1], radius=220, fill=GREEN)
        else:
            d.rectangle([0, 0, S, S], fill=GREEN)
        bike(d, S / 2, S / 2 + 20, 0.56 * S, 40)
    return im.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    make(192).save(os.path.join(OUT, "icon-192.png"))
    make(512).save(os.path.join(OUT, "icon-512.png"))
    make(180, rounded=False).save(os.path.join(OUT, "icon-180.png"))
    make(512, maskable=True).save(os.path.join(OUT, "icon-maskable-512.png"))
    print("íconos listos en", os.path.abspath(OUT), file=sys.stderr)
