# dv.py: modern devices drawn with supersampling. Everything here is static art for one theme.
import os
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

W, H = 1056, 660
SS = 3
K = int(os.environ.get("SCALE", "1"))

def rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))

THEMES = {
    "dark": {
        "bg0": rgb("#1a1b1f"), "bg1": rgb("#0d0e11"),
        "metal0": rgb("#55585e"), "metal1": rgb("#2a2c30"), "metal_edge": rgb("#7a7e86"),
        "alu0": rgb("#4b4e54"), "alu1": rgb("#2b2d31"), "alu_edge": rgb("#6d7178"),
        "glass": rgb("#050506"), "well": rgb("#1b1c1f"), "pad": rgb("#3a3d42"),
        "shadow": 0.55,
    },
    "light": {
        "bg0": rgb("#f6f7f9"), "bg1": rgb("#e2e5ea"),
        "metal0": rgb("#e4e6ea"), "metal1": rgb("#a7abb2"), "metal_edge": rgb("#f7f8fa"),
        "alu0": rgb("#e1e3e7"), "alu1": rgb("#b5b9c0"), "alu_edge": rgb("#f5f6f8"),
        "glass": rgb("#060607"), "well": rgb("#c4c7cd"), "pad": rgb("#d3d6db"),
        "shadow": 0.28,
    },
}

class Canvas:
    """Premultiplied RGBA float canvas at SS x the frame size."""
    def __init__(self, w=W, h=H):
        self.w, self.h = w * SS * K, h * SS * K
        self.rgb = np.zeros((self.h, self.w, 3), np.float32)
        self.a = np.zeros((self.h, self.w), np.float32)

    def paint(self, mask, color, alpha=1.0):
        m = mask * alpha
        c = np.asarray(color, np.float32)
        if c.ndim == 1:
            c = c[None, None, :]
        self.rgb = self.rgb * (1 - m[..., None]) + c * m[..., None]
        self.a = self.a * (1 - m) + m

    def image(self):
        a = np.maximum(self.a, 1e-6)[..., None]
        out = np.concatenate([np.clip(self.rgb / a, 0, 255), self.a[..., None] * 255], axis=2).astype(np.uint8)
        im = Image.fromarray(out, "RGBA")
        # premultiply-aware downsample
        pm = Image.fromarray(np.concatenate([np.clip(self.rgb, 0, 255), self.a[..., None] * 255], axis=2).astype(np.uint8), "RGBA")
        small = pm.resize((self.w // SS, self.h // SS), Image.LANCZOS)
        arr = np.asarray(small, np.float32)
        al = np.maximum(arr[..., 3:4] / 255, 1e-6)
        rgb_ = np.where(arr[..., 3:4] > 0, arr[..., :3] / al, 0)
        return np.concatenate([np.clip(rgb_, 0, 255), arr[..., 3:4]], axis=2).astype(np.uint8)

def S(v):
    return v * SS * K

def rrect_mask(w, h, box, r, blur=0):
    """box in frame px; r = radius or (top, top, bottom, bottom); returns an SS-scale float mask."""
    x0, y0, x1, y1 = [S(v) for v in box]
    rt, rb = (r[0], r[2]) if isinstance(r, (tuple, list)) else (r, r)
    a = Image.new("L", (w, h), 0)
    ImageDraw.Draw(a).rounded_rectangle((x0, y0, x1 - 1, y1 - 1), S(rt), fill=255)
    if rb != rt:
        b = Image.new("L", (w, h), 0)
        ImageDraw.Draw(b).rounded_rectangle((x0, y0, x1 - 1, y1 - 1), S(rb), fill=255)
        A, B = np.asarray(a).copy(), np.asarray(b)
        mid = int((y0 + y1) / 2)
        A[mid:] = B[mid:]
        a = Image.fromarray(A)
    if blur:
        a = a.filter(ImageFilter.GaussianBlur(S(blur)))
    return np.asarray(a, np.float32) / 255

def poly_mask(w, h, pts, blur=0):
    im = Image.new("L", (w, h), 0)
    ImageDraw.Draw(im).polygon([(S(x), S(y)) for x, y in pts], fill=255)
    if blur:
        im = im.filter(ImageFilter.GaussianBlur(S(blur)))
    return np.asarray(im, np.float32) / 255

def ellipse_mask(w, h, box, blur=0):
    im = Image.new("L", (w, h), 0)
    ImageDraw.Draw(im).ellipse([S(v) for v in box], fill=255)
    if blur:
        im = im.filter(ImageFilter.GaussianBlur(S(blur)))
    return np.asarray(im, np.float32) / 255

def vgrad(w, h, y0, y1, c0, c1):
    yy = (np.arange(h, dtype=np.float32) / (SS * K) - y0) / max(1e-6, (y1 - y0))
    t = np.clip(yy, 0, 1)[:, None, None]
    c = np.asarray(c0, np.float32)[None, None, :] * (1 - t) + np.asarray(c1, np.float32)[None, None, :] * t
    return np.broadcast_to(c, (h, w, 3))

def hgrad(w, h, x0, x1, stops):
    """stops: [(t, color)]"""
    xx = (np.arange(w, dtype=np.float32) / (SS * K) - x0) / max(1e-6, (x1 - x0))
    xx = np.clip(xx, 0, 1)
    ts = np.array([s[0] for s in stops], np.float32)
    cs = np.array([s[1] for s in stops], np.float32)
    out = np.stack([np.interp(xx, ts, cs[:, k]) for k in range(3)], axis=-1)
    return np.broadcast_to(out[None, :, :], (h, w, 3))

def mix(a, b, t):
    return tuple(a[i] * (1 - t) + b[i] * t for i in range(3))

def background(theme):
    th = THEMES[theme]
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    d = np.sqrt(((xx - W * 0.52) / (W * 0.75)) ** 2 + ((yy - H * 0.42) / (H * 0.85)) ** 2)
    t = np.clip(d, 0, 1)[..., None] ** 1.4
    c0 = np.asarray(th["bg0"], np.float32)
    c1 = np.asarray(th["bg1"], np.float32)
    return c0 * (1 - t) + c1 * t

class Device:
    def __init__(self, layer, screen, radius):
        self.layer = layer          # HxWx4 uint8 art (frame size)
        self.screen = screen        # (x, y, w, h) frame px, float
        self.radius = radius

def phone(theme, x, y, sw, sh, crop_bottom=True):
    """Screen at (x, y) of sw x sh; body grows around it."""
    th = THEMES[theme]
    cv = Canvas()
    bez, rim = 11, 3.5
    R = 50
    bx0, by0, bx1, by1 = x - bez - rim, y - bez - rim, x + sw + bez + rim, y + sh + bez + rim
    w, h = cv.w, cv.h
    # shadow
    sm = rrect_mask(w, h, (bx0 + 6, by0 + 18, bx1 + 6, by1 + 18), R, blur=16)
    cv.paint(sm, (0, 0, 0), th["shadow"] * 0.9)
    # side buttons
    for (bx, byy, bh) in ((bx1 - 1, by0 + 150, 64), (bx0 - 2.5, by0 + 118, 40), (bx0 - 2.5, by0 + 168, 40)):
        m = rrect_mask(w, h, (bx, byy, bx + 3.5, byy + bh), 1.5)
        cv.paint(m, th["metal1"], 1)
    # frame metal with a horizontal sheen
    fm = rrect_mask(w, h, (bx0, by0, bx1, by1), R)
    fr = hgrad(w, h, bx0, bx1, [(0, th["metal1"]), (0.06, th["metal0"]), (0.5, mix(th["metal0"], th["metal1"], 0.35)), (0.94, th["metal0"]), (1, th["metal1"])])
    cv.paint(fm, fr)
    em = rrect_mask(w, h, (bx0 + 0.8, by0 + 0.8, bx1 - 0.8, by1 - 0.8), R - 0.8) - rrect_mask(w, h, (bx0 + 1.6, by0 + 1.6, bx1 - 1.6, by1 - 1.6), R - 1.6)
    cv.paint(np.clip(em, 0, 1), th["metal_edge"], 0.55)
    # glass
    gm = rrect_mask(w, h, (bx0 + rim, by0 + rim, bx1 - rim, by1 - rim), R - rim)
    cv.paint(gm, th["glass"])
    # screen area stays glass-black; content is composited later
    art = cv.image()
    return Device(art, (x, y, sw, sh), R - rim - bez)

def laptop(theme, x, y, sw, sh):
    th = THEMES[theme]
    cv = Canvas()
    w, h = cv.w, cv.h
    bl, bt, bb = 9, 13, 10        # bezels
    rim = 2.2
    lx0, ly0, lx1, ly1 = x - bl - rim, y - bt - rim, x + sw + bl + rim, y + sh + bb + rim
    deck_h, flare, lip = 15, 30, 5
    dx0, dx1 = lx0 - flare, lx1 + flare
    dy0, dy1 = ly1 + 1.5, ly1 + 1.5 + deck_h
    # shadows: contact under the deck and a soft one behind the lid
    cv.paint(ellipse_mask(w, h, (dx0 + 10, dy1 - 6, dx1 - 10, dy1 + 16), blur=9), (0, 0, 0), th["shadow"] * 0.85)
    cv.paint(rrect_mask(w, h, (lx0 + 8, ly0 + 14, lx1 - 8, ly1 + 6), 14, blur=14), (0, 0, 0), th["shadow"] * 0.45)
    # deck: top face (perspective trapezoid) and front lip
    top = poly_mask(w, h, [(lx0 - 2, dy0), (lx1 + 2, dy0), (dx1, dy1 - lip), (dx0, dy1 - lip)])
    cv.paint(top, vgrad(w, h, dy0, dy1 - lip, th["alu0"], mix(th["alu0"], th["alu1"], 0.45)))
    # keyboard well, a thin dark band in perspective
    kw = poly_mask(w, h, [(lx0 + 16, dy0 + 1.6), (lx1 - 16, dy0 + 1.6), (lx1 - 6, dy0 + 5.2), (lx0 + 6, dy0 + 5.2)])
    cv.paint(kw, th["well"], 0.9)
    # trackpad
    cx = (dx0 + dx1) / 2
    tp = poly_mask(w, h, [(cx - 46, dy0 + 6.6), (cx + 46, dy0 + 6.6), (cx + 54, dy1 - lip - 1.2), (cx - 54, dy1 - lip - 1.2)])
    cv.paint(tp, th["pad"], 0.55)
    # front lip with rounded ends and a thumb scoop
    lipm = rrect_mask(w, h, (dx0, dy1 - lip, dx1, dy1), (1, 1, 3, 3))
    cv.paint(lipm, vgrad(w, h, dy1 - lip, dy1, th["alu1"], mix(th["alu1"], (0, 0, 0), 0.35)))
    scoop = ellipse_mask(w, h, (cx - 34, dy1 - lip - 1.6, cx + 34, dy1 - lip + 2.2))
    cv.paint(scoop, mix(th["alu1"], (0, 0, 0), 0.25), 0.8)
    hl = poly_mask(w, h, [(dx0 + 1, dy1 - lip - 0.2), (dx1 - 1, dy1 - lip - 0.2), (dx1 - 1, dy1 - lip + 0.7), (dx0 + 1, dy1 - lip + 0.7)])
    cv.paint(hl, th["alu_edge"], 0.6)
    # hinge shadow strip
    hg = rrect_mask(w, h, (lx0 + 14, ly1 - 1, lx1 - 14, dy0 + 2.4), 1.5)
    cv.paint(hg, mix(th["alu1"], (0, 0, 0), 0.55), 1)
    # lid: aluminium rim, then glass bezel
    lm = rrect_mask(w, h, (lx0, ly0, lx1, ly1), (13, 13, 3, 3))
    cv.paint(lm, vgrad(w, h, ly0, ly1, th["alu_edge"], th["alu1"]))
    gm = rrect_mask(w, h, (lx0 + rim, ly0 + rim, lx1 - rim, ly1 - rim * 0.6), (11, 11, 2, 2))
    cv.paint(gm, th["glass"])
    cam = ellipse_mask(w, h, (x + sw / 2 - 2.2, ly0 + rim + 4.2, x + sw / 2 + 2.2, ly0 + rim + 8.6))
    cv.paint(cam, (24, 26, 30), 1)
    return Device(cv.image(), (x, y, sw, sh), 3)

def monitor(theme, x, y, sw, sh, base=True):
    th = THEMES[theme]
    cv = Canvas()
    w, h = cv.w, cv.h
    b, chin = 7, 13
    px0, py0, px1, py1 = x - b, y - b, x + sw + b, y + sh + chin
    cx = (px0 + px1) / 2
    neck_w0, neck_w1 = 46, 54
    ny0, ny1 = py1 - 30, py1 + 82
    base_w, base_h = 220, 15
    by0 = ny1 - 4
    # floor shadow
    if base:
      cv.paint(ellipse_mask(w, h, (cx - base_w / 2 - 14, by0 + base_h - 8, cx + base_w / 2 + 14, by0 + base_h + 12), blur=8), (0, 0, 0), th["shadow"] * 0.9)
    if base:
      # base: top face and front edge
      bt = poly_mask(w, h, [(cx - base_w / 2 + 16, by0), (cx + base_w / 2 - 16, by0), (cx + base_w / 2, by0 + base_h - 4), (cx - base_w / 2, by0 + base_h - 4)])
      cv.paint(bt, vgrad(w, h, by0, by0 + base_h - 4, mix(th["metal0"], th["metal1"], 0.15), mix(th["metal0"], th["metal1"], 0.6)))
      bf = rrect_mask(w, h, (cx - base_w / 2, by0 + base_h - 4.5, cx + base_w / 2, by0 + base_h), (1, 1, 2.5, 2.5))
      cv.paint(bf, mix(th["metal1"], (0, 0, 0), 0.3))
    # neck, narrower at the top, with a vertical sheen
    nk = poly_mask(w, h, [(cx - neck_w0 / 2, ny0), (cx + neck_w0 / 2, ny0), (cx + neck_w1 / 2, ny1), (cx - neck_w1 / 2, ny1)])
    cv.paint(nk, hgrad(w, h, cx - neck_w1 / 2, cx + neck_w1 / 2, [(0, th["metal1"]), (0.3, th["metal0"]), (0.55, mix(th["metal0"], th["metal1"], 0.3)), (1, th["metal1"])]))
    cv.paint(poly_mask(w, h, [(cx - neck_w1 / 2, ny1 - 3), (cx + neck_w1 / 2, ny1 - 3), (cx + neck_w1 / 2 + 2, ny1 + 1), (cx - neck_w1 / 2 - 2, ny1 + 1)]), mix(th["metal1"], (0, 0, 0), 0.25))
    # panel shadow and panel
    cv.paint(rrect_mask(w, h, (px0 + 6, py0 + 14, px1 - 6, py1 + 10), 10, blur=14), (0, 0, 0), th["shadow"] * 0.55)
    pm = rrect_mask(w, h, (px0 - 1.4, py0 - 1.4, px1 + 1.4, py1 + 1.4), 9)
    cv.paint(pm, vgrad(w, h, py0, py1, th["metal_edge"], th["metal1"]))
    gm = rrect_mask(w, h, (px0, py0, px1, py1), 8)
    cv.paint(gm, th["glass"])
    chm = rrect_mask(w, h, (px0, py1 - chin + 2, px1, py1), (0, 0, 8, 8))
    cv.paint(chm, (16, 17, 19), 1)
    return Device(cv.image(), (x, y, sw, sh), 2)
