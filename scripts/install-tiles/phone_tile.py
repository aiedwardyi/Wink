# phone_tile.py <lang> <theme> <out.rgb|-> [t,t,...]: the phone install tile. One phone and one PC (the monitor): the phone sends,
# a wire lights from the phone to the PC, the PC wakes and does the work, the answer lands on the phone, the wire pulls back.
# POINTER=path is what ships (ship.sh); POINTER=none is the same clip without the wire. SCALE=2 renders 2112x1320.
# Devices, screen wake and loop are d461aafca's; the laptop, the PC switcher and the other pointers (6a0631866) are gone.
import sys, os, json, math, tempfile
sys.dont_write_bytecode = True   # importing dv must not leave __pycache__ in the repo
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import dv

FPS, K = 60, dv.K
W, H = dv.W * K, dv.H * K
HERE = os.path.dirname(os.path.abspath(__file__))
# TILE_CAP: the phone and PC captures (cap2 of the TILE-PHONE-REDO kit); TILE_CACHE: where the device layer caches go
CAP = os.environ.get("TILE_CAP", os.path.join(HERE, "..", "kit", "cap2"))
if not os.path.isdir(CAP):
    sys.exit("phone_tile.py: set TILE_CAP to the capture folder (cap2 of the TILE-PHONE-REDO kit)")
FONT = os.environ.get("TILE_FONT", "C:/Windows/Fonts/seguisb.ttf")   # the status bar font, Segoe UI Semibold
if not os.path.isfile(FONT):
    sys.exit("phone_tile.py: set TILE_FONT to a .ttf for the status bar (the clips use Segoe UI Semibold, seguisb.ttf)")
CACHE = os.environ.get("TILE_CACHE", os.path.join(tempfile.gettempdir(), "wink-tile-cache"))
os.makedirs(CACHE, exist_ok=True)
lang, theme, out = sys.argv[1], sys.argv[2], sys.argv[3]
stills = [float(t) for t in sys.argv[4].split(",")] if len(sys.argv) > 4 else None
skin = "precision" if theme == "dark" else "messenger"
rep = json.load(open(os.path.join(CAP, "report-%s.json" % lang), encoding="utf-8"))
SB1, PW1 = 34, 306
# the monitor keeps d461aafca's size and x; with the laptop gone it sits lower, its stand and base showing, centred on the phone
MON_Y = int(os.environ.get("MONY", 150))
LAY1 = {"pho": (64, 30, PW1, SB1 + round(660 * PW1 / 360)), "mon": (590, MON_Y, 432, 243)}
LAY = {k: tuple(v * K for v in b) for k, b in LAY1.items()}
SB, PS = SB1 * K, PW1 * K / 360
TIME = {("en", "dark"): "12:00", ("en", "light"): "11:01", ("ko", "dark"): "11:02", ("ko", "light"): "11:04"}[(lang, theme)]
COL = {
    "dark": {"accent": (146, 159, 255), "tap": (255, 255, 255), "tap_a": 0.26, "dim": float(os.environ.get("DIM", 0.28))},
    "light": {"accent": (8, 102, 217), "tap": (20, 22, 26), "tap_a": 0.16, "dim": float(os.environ.get("DIM", 0.55))},
}[theme]
EDGE = float(os.environ.get("EDGE", 0))
LIFT = float(os.environ.get("LIFT", 0))
px, py, pw, VIS = LAY["pho"]

def ease(t):
    t = min(1.0, max(0.0, t))
    return t * t * (3 - 2 * t)

def ramp(f, a, b):
    return min(1.0, max(0.0, (f - a) / float(b - a)))

def load(key, name):
    return Image.open(os.path.join(CAP, "%s-%s-%s-%s.png" % (key, lang, skin, name))).convert("RGB")

def statusbar(bg):
    ink = (245, 246, 248) if sum(bg) / 3 < 128 else (18, 19, 22)
    s = 4 * K
    im = Image.new("RGBA", (PW1 * s, SB1 * s), tuple(int(v) for v in bg) + (255,))
    g = ImageDraw.Draw(im)
    font = ImageFont.truetype(FONT, int(14.5 * s))
    cy = SB1 * s * 0.56
    g.text((31 * s, cy), TIME, font=font, fill=ink, anchor="lm")
    iw, ih = 88, 25
    g.rounded_rectangle(((PW1 - iw) / 2 * s, 7 * s, (PW1 + iw) / 2 * s, (7 + ih) * s), radius=ih / 2 * s, fill=(0, 0, 0))
    bx1 = (PW1 - 27) * s
    bw, bh = 23 * s, 11 * s
    bx0, by0 = bx1 - bw, cy - bh / 2
    dimink = tuple(int(bg[i] * 0.55 + ink[i] * 0.45) for i in range(3))
    g.rounded_rectangle((bx0, by0, bx1, by0 + bh), radius=3.4 * s, outline=dimink, width=int(1.1 * s))
    g.rounded_rectangle((bx0 + 2.1 * s, by0 + 2.1 * s, bx0 + bw * 0.8, by0 + bh - 2.1 * s), radius=1.7 * s, fill=ink)
    g.rounded_rectangle((bx1 + 1.3 * s, cy - 2 * s, bx1 + 2.6 * s, cy + 2 * s), radius=1 * s, fill=dimink)
    wx, wy = bx0 - 14 * s, cy + 4.6 * s
    for r in (10.2, 6.6):
        g.arc((wx - r * s, wy - r * s, wx + r * s, wy + r * s), 225, 315, fill=ink, width=int(2.1 * s))
    g.pieslice((wx - 3.4 * s, wy - 3.4 * s, wx + 3.4 * s, wy + 3.4 * s), 225, 315, fill=ink)
    sx = wx - 34 * s
    for i in range(4):
        hh = (4 + i * 2.4) * s
        g.rounded_rectangle((sx + i * 4.6 * s, cy + 5.2 * s - hh, sx + i * 4.6 * s + 3.1 * s, cy + 5.2 * s), radius=0.9 * s, fill=ink)
    return np.asarray(im.convert("RGB").resize((pw, SB), Image.LANCZOS), np.float32)

_cache = {}
def phone(key, name):
    k = ("P", key, name)
    if k not in _cache:
        img = load(key, "P" + name)
        c = np.asarray(img.resize((pw, round(img.height * pw / img.width)), Image.LANCZOS), np.float32)
        bg = np.asarray(img)[2, img.width // 2].astype(np.float32)
        scr = np.empty((VIS, pw, 3), np.float32)
        scr[:SB] = statusbar(bg)
        n = min(VIS - SB, c.shape[0])
        scr[SB:SB + n] = c[:n]
        if SB + n < VIS:
            scr[SB + n:] = c[-1]
        _cache[k] = scr
    return _cache[k]

PCF = {"lanczos": Image.LANCZOS, "box": Image.BOX, "bicubic": Image.BICUBIC}[os.environ.get("PCF", "lanczos")]
PCBLUR = float(os.environ.get("PCBLUR", 0))
def pc(key, name):
    k = ("C", key, name)
    if k not in _cache:
        x, y, w, h = LAY[key]
        im = load(key, "C" + name).resize((w, h), PCF)
        if PCBLUR:
            im = im.filter(ImageFilter.GaussianBlur(PCBLUR * K))
        _cache[k] = np.asarray(im, np.float32)
    return _cache[k]

def screen_mask():
    s = 4
    m = Image.new("L", (pw * s, VIS * s), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, pw * s - 1, VIS * s - 1), radius=35.5 * K * s, fill=255)
    return (np.asarray(m.resize((pw, VIS), Image.LANCZOS), np.float32) / 255)[..., None]

def edge_map(key):
    x, y, w, h = LAY1[key]
    cv = dv.Canvas()
    ring = dv.rrect_mask(cv.w, cv.h, (x - 1.6, y - 1.6, x + w + 1.6, y + h + 1.6), 3, blur=0.9) - dv.rrect_mask(cv.w, cv.h, (x + 0.4, y + 0.4, x + w - 0.4, y + h - 0.4), 1.5, blur=0.9)
    return np.asarray(Image.fromarray((np.clip(ring, 0, 1) * 255).astype(np.uint8)).resize((W, H), Image.LANCZOS), np.float32)[..., None] / 255

def tap(fr, x, y, age):
    if age < 0 or age > 18:
        return
    a = COL["tap_a"] * (age / 3.0 if age < 3 else max(0.0, 1 - (age - 5) / 13.0) if age > 5 else 1.0)
    r = (14 + 5 * ease(age / 8.0)) * K
    x0, x1, y0, y1 = max(0, int(x - r - 3 * K)), min(W, int(x + r + 4 * K)), max(0, int(y - r - 3 * K)), min(H, int(y + r + 4 * K))
    yy, xx = np.mgrid[y0:y1, x0:x1]
    d = np.sqrt((xx - x) ** 2 + (yy - y) ** 2)
    A = (np.clip(r - d + 0.5, 0, 1) * a)[..., None]
    reg = fr[y0:y1, x0:x1]
    reg[:] = reg * (1 - A) + np.asarray(COL["tap"], np.float32) * A

# ---- timeline: one beat. The freed time (no laptop beat, no switch) is rest before the tap and after the wire pulls back.
D = rep["mon-%s-%s" % (lang, skin)]
n2 = D["typed"]
WF = 8
ASK = {"en": "Fix the signup page", "ko": "회원가입 페이지 고쳐 줘"}[lang]
def word_ends(s):
    return [i for i in range(1, len(s) + 1) if i == len(s) or s[i] == " "]
W2 = word_ends(ASK)
assert W2[-1] == n2, (W2, n2)
ARR, LAND = 6, 10
WAKE = int(os.environ.get("WAKE", 8))
HOLD = int(os.environ.get("HOLD", 0))
DIS = int(os.environ.get("DIS", 8))
N = int(os.environ.get("FRAMES", 351))     # loop length, d461aafca's
E = {}
E["tapC"] = int(os.environ.get("LEAD", 50))
E["type"] = E["tapC"] + 6
E["send"] = E["type"] + len(W2) * WF + 4
E["sent"] = E["send"] + 3
E["arr"] = E["sent"] + ARR
E["tool"] = E["arr"] + 12
E["rep"] = E["tool"] + 38
E["land"] = E["rep"] + LAND
E["back"] = E["land"] + int(os.environ.get("BACK", 75))   # the wire stays lit while the answer is read, then pulls back
E["end"] = N - HOLD - DIS
assert E["end"] >= E["back"] + 40, E

def ph(x, y):
    return (px + x * PS, py + SB + y * PS)

def center(b):
    return (b[0] + b[2] / 2, b[1] + b[3] / 2)

SEND = ph(*center(D["send"]))
COMP = ph(150, center(D["send"])[1])

def phone_at(f):
    k = "mon"
    if f < E["tapC"] + 3: return phone(k, "0")
    if f < E["type"]: return phone(k, "focus")
    if f < E["sent"]: return phone(k, "t%02d" % W2[min(len(W2) - 1, (f - E["type"]) // WF)])
    if f < E["tool"]: return phone(k, "1")
    if f < E["land"]: return phone(k, "2")
    return phone(k, "3")

def pc_state(key, f, arr, tool, rp):
    if f < arr: return pc(key, "0")
    if f < tool: return pc(key, "1")
    if f < rp: return pc(key, "2")
    if f < rp + 20: return pc(key, "3")
    return pc(key, "4")

# the idle screen sits dimmed; the PC wakes as the phone's line reaches it
def awake(key, f):
    return ease(ramp(f, E["arr"], E["arr"] + WAKE))

def bump(f, arr):
    if f < arr or f > arr + 40: return 0.0
    return ease(ramp(f, arr, arr + 8)) * (1 - ease(ramp(f, arr + 14, arr + 40)))

EDGEHOLD = os.environ.get("EDGEHOLD") == "1"
def glow(key, f):
    return ease(ramp(f, E["arr"], E["arr"] + 6)) * (1 - ease(ramp(f, E["land"], E["land"] + 10)))

def over(dst, rgba):
    a = rgba[..., 3:4].astype(np.float32) / 255
    dst[:] = dst * (1 - a) + rgba[..., :3].astype(np.float32) * a
LAYKEY = "1pc-y%d" % MON_Y
BASE = os.path.join(CACHE, "base-%s-%s-K%d.npy" % (LAYKEY, theme, K))
if os.path.exists(BASE):
    base = np.load(BASE)
else:
    base = np.empty((H, W, 3), np.float32)
    base[:] = (19, 20, 24) if theme == "dark" else (238, 240, 243)
    for dev in (dv.monitor(theme, *LAY1["mon"]), dv.phone(theme, *LAY1["pho"])):
        over(base, dev.layer)
    np.save(BASE, base)
MASK = screen_mask()
EDGES = {"mon": edge_map("mon")} if EDGE else None

def paste_pc(fr, key, img, f, arr):
    x, y, w, h = LAY[key]
    dim = COL["dim"]
    scr = img * (dim + (1 - dim) * awake(key, f))
    b = bump(f, arr)
    if LIFT and b:
        scr = scr + (255 - scr) * (LIFT * b)
    fr[y:y + h, x:x + w] = scr
    g = glow(key, f) if EDGEHOLD else b
    if EDGE and g:
        a = EDGES[key] * (EDGE * g)
        fr[:] = fr * (1 - a) + np.asarray(COL["accent"], np.float32) * a


# ---- pointer: the wire that ties the phone to the PC it is driving. POINTER=none leaves it out.
import cv2
POINTER = os.environ.get("POINTER", "none")
DARK = theme == "dark"
ACC = np.asarray(COL["accent"], np.float32)
SUB = [-0.25, -0.083, 0.083, 0.25]     # sub-frame times: a 180-degree shutter, so a moving head or bubble blurs like film instead of strobing

def eout(t):
    t = min(1.0, max(0.0, t))
    return 1 - (1 - t) ** 3

# device bodies without their soft shadows: the wire runs behind the devices, so it leaves the phone's edge and goes into the PC's
OCCF = os.path.join(CACHE, "occ-%s-%s-K%d.npy" % (LAYKEY, theme, K))
if os.path.exists(OCCF):
    OCC = np.load(OCCF)
elif POINTER == "path":
    OCC = np.zeros((H, W), np.float32)
    for dev in (dv.monitor(theme, *LAY1["mon"]), dv.phone(theme, *LAY1["pho"])):
        OCC = np.maximum(OCC, np.clip((dev.layer[..., 3].astype(np.float32) / 255 - 0.72) / 0.26, 0, 1))
    np.save(OCCF, OCC)

class Stroke:
    """A polyline in 1x px, kept as distance and arc-length maps over its box so any stretch of it can be drawn anti-aliased."""
    def __init__(self, pts, pad=14):
        P = np.asarray(pts, np.float64) * K
        seg = np.diff(P, axis=0)
        sl = np.hypot(seg[:, 0], seg[:, 1])
        ok = sl > 1e-6
        P = np.concatenate([P[:1], P[1:][ok]])
        seg, sl = seg[ok], sl[ok]
        self.P, self.cum, self.L = P, np.concatenate([[0.0], np.cumsum(sl)]), float(sl.sum())
        x0, y0 = int(max(0, np.floor(P[:, 0].min() - pad * K))), int(max(0, np.floor(P[:, 1].min() - pad * K)))
        x1, y1 = int(min(W, np.ceil(P[:, 0].max() + pad * K))), int(min(H, np.ceil(P[:, 1].max() + pad * K)))
        self.box = (x0, y0, x1, y1)
        yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float64) + 0.5
        d = np.full(xx.shape, np.inf)
        s = np.zeros(xx.shape)
        for i in range(len(seg)):
            ax, ay = P[i]
            vx, vy = seg[i]
            t = np.clip(((xx - ax) * vx + (yy - ay) * vy) / (sl[i] ** 2), 0, 1)
            di = np.hypot(xx - ax - t * vx, yy - ay - t * vy)
            m = di < d
            d[m] = di[m]
            s[m] = self.cum[i] + t[m] * sl[i]
        self.d, self.s, self.xx, self.yy = d, s, xx, yy
        self.vis = 1 - OCC[y0:y1, x0:x1] if POINTER == "path" else 1

    def at(self, s):
        s = min(max(s, 0.0), self.L)
        i = min(int(np.searchsorted(self.cum, s, side="right")) - 1, len(self.cum) - 2)
        u = (s - self.cum[i]) / max(1e-9, self.cum[i + 1] - self.cum[i])
        return self.P[i] + u * (self.P[i + 1] - self.P[i])

    def cover(self, s0, s1, hw):
        """coverage of the stretch between arc lengths s0 and s1, round ends; hw = half width in 1x px"""
        if s1 - s0 < 1e-3:
            return np.zeros(self.d.shape, np.float32)
        d = self.d.copy()
        for mask, p in ((self.s < s0, self.at(s0)), (self.s > s1, self.at(s1))):
            d[mask] = np.hypot(self.xx[mask] - p[0], self.yy[mask] - p[1])
        return np.clip(hw * K + 0.5 - d, 0, 1).astype(np.float32)

    def blurred(self, f, part, hw):
        """part(t) -> (s0, s1) at time t; coverage averaged over the shutter"""
        acc = None
        for dt in SUB:
            c = self.cover(*part(f + dt), hw)
            acc = c if acc is None else acc + c
        return acc / len(SUB)

def lay(fr, st, cov, col, a, glow=0.0, gs=2.4):
    if a <= 0 or not cov.any():
        return
    x0, y0, x1, y1 = st.box
    reg = fr[y0:y1, x0:x1]
    if glow:
        g = cv2.GaussianBlur(cov, (0, 0), gs * K) * (glow * a) * st.vis
        reg += col * g[..., None]
    A = (cov * a * st.vis)[..., None]
    reg[:] = reg * (1 - A) + col * A

def rounded(pts, r):
    """orthogonal corner points -> polyline whose corners are arcs of radius r"""
    pts = [np.asarray(p, np.float64) for p in pts]
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        p0, p1, p2 = pts[i - 1], pts[i], pts[i + 1]
        u1, u2 = (p1 - p0) / np.linalg.norm(p1 - p0), (p2 - p1) / np.linalg.norm(p2 - p1)
        rr = min(r, np.linalg.norm(p1 - p0) / 2, np.linalg.norm(p2 - p1) / 2)
        a, c = p1 - u1 * rr, p1 - u1 * rr + u2 * rr
        a0, a1 = np.arctan2(*(a - c)[::-1]), np.arctan2(*((p1 + u2 * rr) - c)[::-1])
        da = (a1 - a0 + np.pi) % (2 * np.pi) - np.pi
        out += [c + rr * np.array([np.cos(a0 + da * k / 16), np.sin(a0 + da * k / 16)]) for k in range(17)]
    out.append(pts[-1])
    return out

# 1x anchors: the phone body's right edge and the monitor panel's left edge; the wire reaches a few px into both bodies so it
# meets the edges with no gap
PH_X, MON_X = 384.5, 581.6
PH_ASK_Y = py / K + SB1 + center(D["at1"]["P"]["ask"])[1] * PS / K        # the sent message on the phone
MON_ASK_Y = MON_Y + center(D["at1"]["C"]["ask"])[1] * 432 / 1024         # the same message on the monitor

# The wire: nothing is drawn until the phone sends. A rounded trace then draws itself, lit, out of the phone's edge at the sent
# message's height and into the monitor's edge at the height where that message shows up, stays lit while the monitor works and
# the answer is read, and pulls back into the phone. No route is laid down ahead of time, so it reads as a wire lighting up.
PW_LIT = float(os.environ.get("PWL", 0.8))
PGLOW = float(os.environ.get("PGLOW", 0.5 if DARK else 0.0))
def route():
    xj, r = float(os.environ.get("PXJ", 421)), float(os.environ.get("PR", 12))
    return Stroke(rounded([(PH_X - 6, PH_ASK_Y), (xj, PH_ASK_Y), (xj, MON_ASK_Y), (MON_X + 6, MON_ASK_Y)], r))
if POINTER == "path":
    ROUTE = route()

def draw_path(fr, f):
    if f + 1 <= E["send"]:
        return
    st = ROUTE
    part = lambda t: (0.0, st.L * eout(ramp(t, E["send"] + 1, E["arr"])) * (1 - ease(ramp(t, E["back"], E["back"] + 12))))
    lay(fr, st, st.blurred(f, part, PW_LIT), ACC, 0.95, PGLOW)

def pointer(fr, f):
    if POINTER == "path":
        draw_path(fr, f)

def render(f):
    fr = base.copy()
    paste_pc(fr, "mon", pc_state("mon", f, E["arr"], E["tool"], E["rep"]), f, E["arr"])
    reg = fr[py:py + VIS, px:px + pw]
    reg[:] = reg * (1 - MASK) + phone_at(f) * MASK
    for (t, p) in ((E["tapC"], COMP), (E["send"], SEND)):
        tap(fr, p[0], p[1], f - t)
    pointer(fr, f)
    return fr

# the loop dissolve opens the clip, which ends on its held last state: x264 starves unreferenced end frames at this CRF
LAST = render(E["end"] - 1)
def frame(f):
    if f < HOLD:
        fr = LAST
    elif f < HOLD + DIS:
        u = ease(ramp(f, HOLD, HOLD + DIS))
        fr = LAST * (1 - u) + render(0) * u
    else:
        fr = render(f - HOLD - DIS)
    return np.clip(fr + 0.5, 0, 255).astype(np.uint8)

if stills:
    fs = [int(round(t * FPS)) if t >= 0 else int(-t) for t in stills]
    ims = [Image.fromarray(frame(min(N - 1, f))) for f in fs]
    cols = int(os.environ.get("COLS", 2))
    rows = (len(ims) + cols - 1) // cols
    sc = float(os.environ.get("SC", 0.62))
    crop = os.environ.get("CROP")    # x,y,w,h in 1x px: strips of one region
    if crop:
        cx, cy, cw, chh = [int(round(float(v) * K)) for v in crop.split(",")]
        ims = [im.crop((cx, cy, cx + cw, cy + chh)) for im in ims]
    if os.environ.get("LABEL"):
        for im, fno in zip(ims, fs):
            ImageDraw.Draw(im).text((4, 2), "clip %d / story %d" % (fno, fno - HOLD - DIS), fill=(255, 200, 0))
    tw, th = int(ims[0].width * sc), int(ims[0].height * sc)
    sheet = Image.new("RGB", (tw * cols, th * rows), (128, 128, 128))
    for i, im in enumerate(ims):
        sheet.paste(im.resize((tw, th), Image.LANCZOS), ((i % cols) * tw, (i // cols) * th))
    sheet.save(out)
    print(json.dumps({"N": N, "HOLD": HOLD, "DIS": DIS, "E": E}))
else:
    sink = sys.stdout.buffer if out == "-" else open(out, "wb")
    for f in range(N):
        sink.write(frame(f).tobytes())
    sink.flush()
    sys.stderr.write(json.dumps({"N": N, "HOLD": HOLD, "DIS": DIS, "W": W, "H": H, "E": E}) + "\n")
