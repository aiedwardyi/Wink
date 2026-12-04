# phone_tile.py <lang> <theme> <out.rgb|-> [t,t,...]: phone tile (phone2.py, d461aafca) plus a pointer from the phone to the PC it is
# driving. POINTER=none (d461aafca as shipped) | line | echo | path. Nothing else differs: same devices, glow, timing, loop. SCALE=2 renders 2112x1320.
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
CACHE = os.environ.get("TILE_CACHE", os.path.join(tempfile.gettempdir(), "wink-tile-cache"))
os.makedirs(CACHE, exist_ok=True)
lang, theme, out = sys.argv[1], sys.argv[2], sys.argv[3]
stills = [float(t) for t in sys.argv[4].split(",")] if len(sys.argv) > 4 else None
skin = "precision" if theme == "dark" else "messenger"
rep = json.load(open(os.path.join(CAP, "report-%s.json" % lang), encoding="utf-8"))
SB1, PW1 = 34, 306
LAY1 = {"pho": (64, 30, PW1, SB1 + round(660 * PW1 / 360)), "mon": (590, 46, 432, 243), "lap": (470, 334, 352, 220)}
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
    font = ImageFont.truetype("C:/Windows/Fonts/seguisb.ttf", int(14.5 * s))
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

# ---- timeline
L = rep["lap-%s-%s" % (lang, skin)]
D = rep["mon-%s-%s" % (lang, skin)]
n1, n2 = L["typed"], D["typed"]
WF = 8
ASK = {"en": ("Run the tests", "Fix the signup page"), "ko": ("테스트 돌려 줘", "회원가입 페이지 고쳐 줘")}[lang]
def word_ends(s):
    return [i for i in range(1, len(s) + 1) if i == len(s) or s[i] == " "]
W1, W2 = word_ends(ASK[0]), word_ends(ASK[1])
assert W1[-1] == n1 and W2[-1] == n2, (W1, W2, n1, n2)
ARR, LAND = 6, 10
WAKE, SLEEP = int(os.environ.get("WAKE", 8)), int(os.environ.get("SLEEP", 10))
E = {}
E["tapC1"] = 6
E["type1"] = E["tapC1"] + 6
E["send1"] = E["type1"] + len(W1) * WF + 4
E["sent1"] = E["send1"] + 3
E["arr1"] = E["sent1"] + ARR
E["tool1"] = E["arr1"] + 12
E["rep1"] = E["tool1"] + 38
E["land1"] = E["rep1"] + LAND
E["tapM"] = E["land1"] + 30
E["drw"] = E["tapM"] + 4
E["tapS"] = E["drw"] + 16
E["menu"] = E["tapS"] + 4
E["tapD"] = E["menu"] + 16
E["sw"] = E["tapD"] + 5
E["tapC2"] = E["sw"] + 12
E["type2"] = E["tapC2"] + 6
E["send2"] = E["type2"] + len(W2) * WF + 4
E["sent2"] = E["send2"] + 3
E["arr2"] = E["sent2"] + ARR
E["tool2"] = E["arr2"] + 12
E["rep2"] = E["tool2"] + 38
E["land2"] = E["rep2"] + LAND
E["end"] = E["land2"] + int(os.environ.get("TAIL", 30))
HOLD = int(os.environ.get("HOLD", 0))
DIS = int(os.environ.get("DIS", 8))
N = HOLD + DIS + E["end"]

def ph(x, y):
    return (px + x * PS, py + SB + y * PS)

def center(b):
    return (b[0] + b[2] / 2, b[1] + b[3] / 2)

SEND1, SEND2 = ph(*center(L["send"])), ph(*center(D["send"]))
COMP1, COMP2 = ph(150, center(L["send"])[1]), ph(150, center(D["send"])[1])
MENU_BTN = ph(29, 30)
SWITCH = ph(53, 34)
desk = [r for r in L.get("menuRows", []) if r["id"] == "desk"]
DESK_ROW = ph(*center(desk[0]["box"])) if desk else ph(120, 120)

def phone_at(f):
    if f < E["sw"]:
        k = "lap"
        if f < E["tapC1"] + 3: return phone(k, "0")
        if f < E["type1"]: return phone(k, "focus")
        if f < E["sent1"]: return phone(k, "t%02d" % W1[min(len(W1) - 1, (f - E["type1"]) // WF)])
        if f < E["tool1"]: return phone(k, "1")
        if f < E["land1"]: return phone(k, "2")
        if f < E["drw"]: return phone(k, "3")
        if f < E["drw"] + 2:
            u = ease(ramp(f, E["drw"], E["drw"] + 2))
            return phone(k, "3") * (1 - u) + phone(k, "drawer") * u
        if f < E["menu"]: return phone(k, "drawer")
        if f < E["menu"] + 2:
            u = ease(ramp(f, E["menu"], E["menu"] + 2))
            return phone(k, "drawer") * (1 - u) + phone(k, "menu") * u
        return phone(k, "menu")
    k = "mon"
    if f < E["sw"] + 2:
        u = ease(ramp(f, E["sw"], E["sw"] + 2))
        return phone("lap", "menu") * (1 - u) + phone(k, "0") * u
    if f < E["tapC2"] + 3: return phone(k, "0")
    if f < E["type2"]: return phone(k, "focus")
    if f < E["sent2"]: return phone(k, "t%02d" % W2[min(len(W2) - 1, (f - E["type2"]) // WF)])
    if f < E["tool2"]: return phone(k, "1")
    if f < E["land2"]: return phone(k, "2")
    return phone(k, "3")

def pc_state(key, f, arr, tool, rp):
    if f < arr: return pc(key, "0")
    if f < tool: return pc(key, "1")
    if f < rp: return pc(key, "2")
    if f < rp + 20: return pc(key, "3")
    return pc(key, "4")

# idle screens sit dimmed; a PC wakes as the phone's line reaches it and dims again once the phone moves to the other PC
def awake(key, f):
    if key == "lap":
        return ease(ramp(f, E["arr1"], E["arr1"] + WAKE)) * (1 - ease(ramp(f, E["sw"], E["sw"] + SLEEP)))
    return ease(ramp(f, E["arr2"], E["arr2"] + WAKE))

def bump(f, arr):
    if f < arr or f > arr + 40: return 0.0
    return ease(ramp(f, arr, arr + 8)) * (1 - ease(ramp(f, arr + 14, arr + 40)))

EDGEHOLD = os.environ.get("EDGEHOLD") == "1"
def glow(key, f):
    a, b = (E["arr1"], E["land1"]) if key == "lap" else (E["arr2"], E["land2"])
    return ease(ramp(f, a, a + 6)) * (1 - ease(ramp(f, b, b + 10)))

def over(dst, rgba):
    a = rgba[..., 3:4].astype(np.float32) / 255
    dst[:] = dst * (1 - a) + rgba[..., :3].astype(np.float32) * a
BASE = os.path.join(CACHE, "base4-%s-K%d.npy" % (theme, K))
if os.path.exists(BASE):
    base = np.load(BASE)
else:
    base = np.empty((H, W, 3), np.float32)
    base[:] = (19, 20, 24) if theme == "dark" else (238, 240, 243)
    for dev in (dv.monitor(theme, *LAY1["mon"], base=False), dv.laptop(theme, *LAY1["lap"]), dv.phone(theme, *LAY1["pho"])):
        over(base, dev.layer)
    np.save(BASE, base)
MASK = screen_mask()
EDGES = {k: edge_map(k) for k in ("lap", "mon")} if EDGE else None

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


# ---- pointer: what ties the phone to the PC it is driving. POINTER=none keeps d461aafca's clip; line | echo | path are the three variations.
import cv2
POINTER = os.environ.get("POINTER", "none")
DARK = theme == "dark"
ACC = np.asarray(COL["accent"], np.float32)
INK = np.asarray((255, 255, 255) if DARK else (14, 16, 20), np.float32)
SUB = [-0.25, -0.083, 0.083, 0.25]     # sub-frame times: a 180-degree shutter, so a moving head or bubble blurs like film instead of strobing

def eout(t):
    t = min(1.0, max(0.0, t))
    return 1 - (1 - t) ** 3

# device bodies without their soft shadows: lines run behind the devices, so they leave one device's edge and go into the other's
OCCF = os.path.join(CACHE, "occ4-%s-K%d.npy" % (theme, K))
if os.path.exists(OCCF):
    OCC = np.load(OCCF)
elif POINTER == "path":
    OCC = np.zeros((H, W), np.float32)
    for dev in (dv.monitor(theme, *LAY1["mon"], base=False), dv.laptop(theme, *LAY1["lap"]), dv.phone(theme, *LAY1["pho"])):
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

# 1x anchors: the phone body's right edge, the laptop lid's and the monitor panel's left edges; each line reaches a few px into
# the bodies so it meets the edges with no gap, and its draw is timed on the visible stretch
PH_X, LAP_X, MON_X = 384.5, 458.8, 581.6
def cssy(key, y):
    return (334 + y * 0.4) if key == "lap" else (46 + y * 432 / 1024)
ASK_Y = {k: cssy(k, rep["%s-%s-%s" % (k, lang, skin)]["at1"]["C"]["ask"][1] + rep["%s-%s-%s" % (k, lang, skin)]["at1"]["C"]["ask"][3] / 2) for k in ("lap", "mon")}
PH_ASK_Y = 64 + (rep["lap-%s-%s" % (lang, skin)]["at1"]["P"]["ask"][1] + rep["lap-%s-%s" % (lang, skin)]["at1"]["P"]["ask"][3] / 2) * 0.85
BEATS = (("lap", E["send1"], E["sent1"], E["arr1"], E["rep1"], E["land1"]), ("mon", E["send2"], E["sent2"], E["arr2"], E["rep2"], E["land2"]))

# V1 line, in getwink.dev's "07 Phone" look: a thin gray dashed line floating in the gap between the phone and the PC it is
# driving, a whole number of dashes centred in the gap. It draws from the phone as the message goes out, holds while that PC
# works and fades; when the answer comes back it draws from the PC to the phone and fades.
DASH, GAP = float(os.environ.get("DASH", 6)), float(os.environ.get("GAP", 6))
LW = float(os.environ.get("LW", 0.8))         # half width, 1x px
SOFT = float(os.environ.get("SOFT", 8))       # the drawing end fades over this many 1x px, so dashes arrive instead of popping
LGRAY = np.asarray([float(v) for v in os.environ.get("LG", "86,89,98" if DARK else "160,164,172").split(",")], np.float32)
class Dashes:
    def __init__(self, x0, x1, y):
        per = DASH + GAP
        n = int((x1 - x0 - GAP) // per)
        self.run = n * per - GAP
        a = x0 + (x1 - x0 - self.run) / 2
        X0, X1 = int(np.floor((a - 2) * K)), int(np.ceil((a + self.run + 2) * K))
        Y0, Y1 = int(np.floor((y - LW - 2) * K)), int(np.ceil((y + LW + 2) * K))
        self.box = (X0, Y0, X1, Y1)
        xx = (np.arange(X0, X1) + 0.5) / K - a            # 1x px along the line from its phone end
        yy = (np.arange(Y0, Y1) + 0.5) / K - y
        k = np.clip(np.round((xx - DASH / 2) / per), 0, n - 1)
        dd = np.abs(xx - (k * per + DASH / 2)) - DASH / 2   # 1x px outside the nearest dash
        self.dash = np.clip(0.5 - dd * K, 0, 1).astype(np.float32)[None, :]
        self.cp = np.clip(LW * K + 0.5 - np.abs(yy) * K, 0, 1).astype(np.float32)[:, None]
        self.s = xx.astype(np.float32)[None, :]

    def draw(self, fr, f, head_at, back, a):
        """head_at(t) -> drawn length in 1x px; back draws from the PC end"""
        if a <= 0:
            return
        rv = 0
        for dt in SUB:
            h = head_at(f + dt)
            rv = rv + np.clip(((self.s - (self.run - h)) if back else (h - self.s)) / SOFT, 0, 1)
        A = (self.cp * (self.dash * rv / len(SUB)) * a)[..., None]
        if not A.any():
            return
        X0, Y0, X1, Y1 = self.box
        reg = fr[Y0:Y1, X0:X1]
        reg[:] = reg * (1 - A) + LGRAY * A

if POINTER == "line":
    LINES = {"lap": Dashes(PH_X, LAP_X, ASK_Y["lap"]), "mon": Dashes(PH_X, MON_X, ASK_Y["mon"])}

def draw_line(fr, f):
    for key, snd, sent, arr, rp, land in BEATS:
        d = LINES[key]
        full = d.run + SOFT
        if snd < f + 1 <= rp + 1:
            d.draw(fr, f, lambda t: full * eout(ramp(t, snd + 1, arr)), False, 1 - ease(ramp(f, rp - 10, rp)))
        if rp < f + 1 <= land + 17:
            d.draw(fr, f, lambda t: full * eout(ramp(t, rp, land)), True, 1 - ease(ramp(f, land + 4, land + 16)))

# V3 path: quiet routes from the phone to both PCs are always there; the route to the PC the phone is driving lights from the
# phone as it sends, stays lit while the phone is on that PC, and pulls back into the phone when the phone switches PCs.
V3G = os.environ.get("V3G", "bus")
PW_BASE, PW_LIT = float(os.environ.get("PWB", 0.5)), float(os.environ.get("PWL", 0.8))
PBASE = float(os.environ.get("PBASE", 0.16 if DARK else 0.18))
PGLOW = float(os.environ.get("PGLOW", 0.5 if DARK else 0.0))
def v3_route(key):
    ty, xj, r = float(os.environ.get("PTY", 306)), float(os.environ.get("PXJ", 421)), float(os.environ.get("PR", 12))
    y1 = 443 if key == "lap" else 170.5
    x1 = LAP_X if key == "lap" else MON_X
    if V3G == "bus":
        return Stroke(rounded([(PH_X - 6, ty), (xj, ty), (xj, y1), (x1 + 6, y1)], r))
    # curve: a cubic from the phone's port leaving and arriving level
    p0, p3 = np.array([PH_X - 6, ty]), np.array([x1 + 6, y1])
    dx = p3[0] - p0[0]
    p1, p2 = p0 + [dx * 0.55, 0], p3 - [dx * 0.55, 0]
    ts = np.linspace(0, 1, 64)[:, None]
    return Stroke(list((1 - ts) ** 3 * p0 + 3 * (1 - ts) ** 2 * ts * p1 + 3 * (1 - ts) * ts ** 2 * p2 + ts ** 3 * p3))
if POINTER == "path":
    ROUTES = {k: v3_route(k) for k in ("lap", "mon")}

def draw_path(fr, f):
    for key in ("lap", "mon"):
        st = ROUTES[key]
        lay(fr, st, st.cover(0, st.L, PW_BASE), INK, PBASE)
    for key, snd, sent, arr, rp, land in BEATS:
        st = ROUTES[key]
        if f + 1 <= snd:
            continue
        if key == "lap":
            part = lambda t: (0.0, st.L * eout(ramp(t, snd + 1, arr)) * (1 - ease(ramp(t, E["sw"], E["sw"] + 12))))
        else:
            part = lambda t: (0.0, st.L * eout(ramp(t, snd + 1, arr)))
        lay(fr, st, st.blurred(f, part, PW_LIT), ACC, 0.95, PGLOW)

# V2 echo: the message itself is the pointer. The sent bubble on the phone takes a thin accent ring, drawn out from the side
# that faces the PCs; as the PC wakes, the same message there takes the same ring, drawn from the side that faces the phone.
# Both hold while that PC works and fade. When the answer comes back, the PC's answer rings, then the phone's as it lands.
def bubble_rect(img, tb, dpr):
    """outer rect (CSS px, border included) of the chat bubble around text box tb"""
    im = np.asarray(img, np.int32)
    cy, bx = int((tb[1] + tb[3] / 2) * dpr), int((tb[0] - 4) * dpr)
    fill = im[cy, bx]
    same = lambda c: np.abs(c - fill).max() <= 6
    L, R, T, B = bx, int((tb[0] + tb[2] + 4) * dpr), cy, cy
    while L > 0 and same(im[cy, L - 1]): L -= 1
    while R < im.shape[1] - 1 and same(im[cy, R + 1]): R += 1
    while T > 0 and same(im[T - 1, bx]): T -= 1
    while B < im.shape[0] - 1 and same(im[B + 1, bx]): B += 1
    bg = im[cy, max(0, L - int(5 * dpr))]
    e = dpr if np.abs(im[cy, L - 1] - bg).max() > 6 else 0
    return ((L - e) / dpr, (T - e) / dpr, (R - L + 1 + 2 * e) / dpr, (B - T + 1 + 2 * e) / dpr)

def frame_rect(key, css):
    x, y, w, h = css
    if key == "pho":
        return (px + x * PS, py + SB + y * PS, w * PS, h * PS)
    X, Y, Wd, Hd = LAY[key]
    sc = Wd / (880 if key == "lap" else 1024)
    return (X + x * sc, Y + y * sc, w * sc, h * sc)

RAD = 16                                     # chat bubble corner radius, CSS px
EW = float(os.environ.get("EW", 0.7))        # ring half width, 1x px
EGLOW = float(os.environ.get("EGLOW", 0.45 if DARK else 0.0))
def pill(rect, g, rad, start):
    """closed rounded-rect outline g px outside rect (1x px), from the middle of its left or right side round to it again"""
    x, y, w, h = rect
    x0, y0, x1, y1 = x - g, y - g, x + w + g, y + h + g
    r = min(rad + g, (y1 - y0) / 2, (x1 - x0) / 2)
    pts = []
    for cx, cy, a0 in ((x1 - r, y0 + r, -90), (x1 - r, y1 - r, 0), (x0 + r, y1 - r, 90), (x0 + r, y0 + r, 180)):
        pts += [(cx + r * math.cos(math.radians(a0 + 90 * k / 12)), cy + r * math.sin(math.radians(a0 + 90 * k / 12))) for k in range(13)]
    mid = (y0 + y1) / 2
    if start == "right":
        return [(x1, mid)] + pts[13:] + pts[:13] + [(x1, mid)]
    return [(x0, mid)] + pts[39:] + pts[:39] + [(x0, mid)]

def ring(key, shot, tb, on_phone):
    img = load(key, shot)
    dpr = 3 if on_phone else img.width / (880 if key == "lap" else 1024)
    css = bubble_rect(img, tb, dpr)
    x, y, w, h = [v / K for v in frame_rect("pho" if on_phone else key, css)]
    return Stroke(pill((x, y, w, h), 2.5 if on_phone else 1.5, RAD * w / css[2], "right" if on_phone else "left"))

if POINTER == "echo":
    RINGS = []    # (outline, starts drawing, starts fading, gone)
    for key, snd, sent, arr, rp, land in BEATS:
        R = rep["%s-%s-%s" % (key, lang, skin)]
        RINGS += [(ring(key, "P1", R["at1"]["P"]["ask"], True), sent, rp - 10, rp),
                  (ring(key, "C1", R["at1"]["C"]["ask"], False), arr, rp - 10, rp),
                  (ring(key, "C3", R["at4"]["C"]["reply"], False), rp, land + 3, land + 13),
                  (ring(key, "P3", R["at4"]["P"]["reply"], True), land, land + 7, land + 15)]

def draw_echo(fr, f):
    for st, t0, f0, f1 in RINGS:
        if f + 0.25 < t0 or f >= f1:
            continue
        cov = 0
        for dt in SUB:
            q = eout(ramp(f + dt, t0, t0 + 6)) * st.L / 2      # two ends run round from the start and meet on the far side
            cov = cov + np.maximum(st.cover(0, q, EW), st.cover(st.L - q, st.L, EW))
        lay(fr, st, cov / len(SUB), ACC, 0.95 * (1 - ease(ramp(f, f0, f1))), EGLOW)

def pointer(fr, f):
    if POINTER == "line":
        draw_line(fr, f)
    elif POINTER == "path":
        draw_path(fr, f)
    elif POINTER == "echo":
        draw_echo(fr, f)

def render(f):
    fr = base.copy()
    paste_pc(fr, "lap", pc_state("lap", f, E["arr1"], E["tool1"], E["rep1"]), f, E["arr1"])
    paste_pc(fr, "mon", pc_state("mon", f, E["arr2"], E["tool2"], E["rep2"]), f, E["arr2"])
    reg = fr[py:py + VIS, px:px + pw]
    reg[:] = reg * (1 - MASK) + phone_at(f) * MASK
    for (t, p) in ((E["tapC1"], COMP1), (E["send1"], SEND1), (E["tapM"], MENU_BTN), (E["tapS"], SWITCH), (E["tapD"], DESK_ROW), (E["tapC2"], COMP2), (E["send2"], SEND2)):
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
