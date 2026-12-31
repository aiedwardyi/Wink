// One shader draws every piece of the start page's glass. uMode: 0 a slab that bends and blurs what is behind it,
// 1 its shadow, 2 a drawing, 3 a glow, 4 the background's front ribbon, which passes before the glass, 5 the background itself in the skin's colors.
export const VERTEX = `#version 300 es
in vec2 corner;
uniform mat4 uView, uPlace;
uniform vec2 uHalf;
uniform float uPad;
out vec2 at;
void main() {
  at = corner * (uHalf + uPad);
  gl_Position = uView * uPlace * vec4(at, 0., 1.);
}`;

export const FRAGMENT = `#version 300 es
precision highp float;
in vec2 at;
out vec4 o;
uniform sampler2D uSky, uBack, uPicture;
uniform int uMode, uForm;
uniform vec2 uHalf, uSize, uHead;
uniform float uRadius, uDepth, uAlpha, uDay, uFrost, uLit, uSeen, uInk, uClear, uAspect, uBevel, uSpread, uWipe;
uniform vec3 uEye, uColor, uInkColor, uBase;
uniform vec4 uArc, uMap, uCrop, uEdge, uRibbon;
uniform mat2 uAxes;
uniform mat3 uHue;
const float PI = 3.14159265;

float box(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r;
}
/* how far p is from the rim: a rounded box, a ring, or a piece of a ring */
float rim(vec2 p) {
  if (uForm == 0) return box(p, uHalf, uRadius);
  float l = length(p);
  if (uForm == 1) return abs(l - uArc.x) - uArc.y;
  float a = mod(atan(p.y, p.x) - uArc.w + PI, 2. * PI) - PI;
  return box(vec2(l - uArc.x, a * uArc.x), vec2(uArc.y, uArc.z * uArc.x), uRadius);
}
/* the background's light, in the colors of the skin */
vec3 sky(vec2 u, float blur) {
  return uBase + uHue * (textureLod(uSky, vec2(u.x, 1. - u.y), blur).rgb - mix(vec3(.043, .055, .098), vec3(.974, .98, .992), uDay));
}
vec3 behind(vec2 u, float blur) {
  vec3 c = sky(u, blur);
  if (uSeen > 0.) {
    vec2 v = (u - uMap.xy) / uMap.zw;
    vec4 f = textureLod(uBack, vec2(v.x, 1. - v.y), blur);
    c = c * (1. - f.a) + f.rgb;
  }
  return c;
}

/* the front ribbon of astra-wave.ts once more; uRibbon is its phase, shape, pixel and lamp */
vec4 ribbon(vec2 uv) {
  float x = uv.x, y = (uv.y - .53) * uRibbon.y + .53, t = uRibbon.x + .40, px = uRibbon.z;
  float c = y - (.636 + .086 * sin(5.7 * x - .64) + .062 * sin(4.90 * x - t + 2.79));
  float travel = .5 + .5 * cos(6.283 * x - t + 1.4), ice = .5 + .5 * cos(4.7 * x - t + 2.37);
  float side = smoothstep(.04, .52, abs(x - uRibbon.w)), room = mix(.19 + .81 * side, 1., .35);
  vec3 sky = mix(vec3(.10, .55, 1.), vec3(.68, .87, 1.), uDay);
  vec3 blue = mix(vec3(.04, .30, .99), vec3(.24, .48, 1.), uDay);
  vec3 orchid = mix(vec3(.51, .27, .84), vec3(.90, .68, .97), uDay);
  vec3 frost = mix(vec3(.64, .93, 1.), vec3(1.), uDay);
  vec3 lip = mix(mix(sky, orchid, .7), frost, ice), edge = mix(blue, orchid, .2 + .38 * travel);
  float wide = exp2(-1.44 * c * c / .0144), near = exp2(-1.44 * c * c / .0021), line = exp2(-1.44 * c * c / ((.0005 + px) * (.0005 + px)));
  vec3 k = mix(mix(vec3(.05, .07, .15), vec3(.95, .96, 1.), uDay), edge, .42 * wide);
  k = mix(mix(k, lip, mix(.48, .80, uDay) * near), frost, .45 * line);
  float a = smoothstep(-px, px, c) * (.62 * wide + .20 * near) * smoothstep(0., .10, uv.x) * uAlpha * mix(room, 1., uDay * .5);
  return vec4(k * a, a);
}

void main() {
  vec2 p = at, aspect = vec2(1., uAspect);
  vec2 uv = uMap.xy + vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y) / uSize * uMap.zw;
  if (uMode == 4) { o = ribbon(uv); return; }
  if (uMode == 5) { o = vec4(sky(uv, 0.), 1.); return; }
  float alpha = uAlpha * smoothstep(uEdge.x, uEdge.y, uv.x) * smoothstep(uHead.x, uHead.y, uv.y) * (1. - smoothstep(uEdge.z, uEdge.w, uv.y));
  vec2 q = vec2(p.x / uHalf.x * .5 + .5, .5 - .5 * p.y / uHalf.y);
  if (uMode == 2) {
    vec4 k = texture(uPicture, uCrop.xy + q * uCrop.zw);
    o = vec4(k.rgb * uInkColor, k.a) * alpha;
    return;
  }
  if (uMode == 3) {
    o = vec4(uColor * pow(max(0., 1. - length(p / uHalf)), 2.2) * alpha, 0.);
    return;
  }
  float d = rim(p), aa = max(fwidth(d) * .75, 1e-5);
  if (uMode == 1) {
    float s = max(d, 0.) / uSpread, a = exp(-s * s * .9);
    o = mix(vec4(sky(uv, 4.) * .24 * a, .40 * a), vec4(uHue * vec3(.24, .30, .58) * .13 * a, .13 * a), uDay) * alpha;
    return;
  }

  /* the slab has depth: its side shows where the eye looks past the front */
  vec2 off = (p - uEye.xy) * uDepth / uEye.z;
  float s = d;
  for (int i = 1; i <= 5; i++) s = min(s, rim(p + off * float(i) * .2));
  float cover = clamp(.5 - s / aa, 0., 1.);
  if (cover <= 0.) discard;
  float face = clamp(.5 - d / aa, 0., 1.);

  /* where the rim leans, the light behind it bends */
  float h = .006 * max(uHalf.y, .2);
  vec2 g = vec2(rim(p + vec2(h, 0.)) - rim(p - vec2(h, 0.)), rim(p + vec2(0., h)) - rim(p - vec2(0., h)));
  g /= max(length(g), 1e-5);
  vec2 lean = uAxes * g;
  lean.y = -lean.y;
  float e = clamp(max(-d, 0.) / uBevel, 0., 1.), lip = 1. - sqrt(e * (2. - e));
  vec2 bend = -lean * lip * .075 * aspect;
  float turn = 6.283 * fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(.06711, .00584))));
  vec3 b = vec3(0.);
  for (int i = 0; i < 4; i++) {
    float a = turn + float(i) * 1.5708;
    b += behind(uv + bend + vec2(cos(a), sin(a) * uAspect) * uFrost * .011, uFrost * 4.4 * (1. - .45 * lip));
  }
  b *= .25;
  if (uClear > 0.) b = mix(b, sky(uCrop.xy + (q + bend * .8) * uCrop.zw, .6) * mix(1.45, 1., uDay), uClear);

  vec3 near = sky(uv + lean * .10 * aspect, 3.2);
  vec3 veil = uHue * mix(vec3(.030, .045, .100), vec3(.105, .135, .250), smoothstep(-1., 1., p.y / uHalf.y + .35 * p.x / uHalf.x));
  vec3 night = b * 1.30 + veil * (1. - .85 * uClear);
  vec3 day = mix(b, vec3(1.), mix(.50, .72, smoothstep(-1., 1., p.y / uHalf.y)) * (1. - uClear));
  vec3 c = mix(mix(night, day, uDay), uColor + near * .25 * (1. - uDay), uLit);

  /* a picture runs into the glass from the left behind a bright line */
  if (uInk > 0.) {
    vec4 k = texture(uPicture, uCrop.xy + q * uCrop.zw);
    float x = q.x * .86 + q.y * .14, to = uWipe * 1.34, line = (x - to + .10) / .07;
    c = mix(c, uInkColor * (k.rgb / max(k.a, 1e-4)), k.a * uInk * (1. - smoothstep(to - .22, to, x)));
    c += mix(uHue * vec3(.55, .74, 1.), vec3(.5), uDay) * exp(-line * line) * (1. - smoothstep(.86, 1., uWipe)) * smoothstep(0., .06, uWipe);
  }

  float k1 = max(dot(lean, normalize(vec2(-.55, -.83))), 0.), k2 = max(dot(lean, normalize(vec2(.62, .78))), 0.);
  float line = clamp(1.15 - abs(d + aa * .9) / (aa * 1.15), 0., 1.) * (1. - step(.91, uLit) * mix(.6, 1., uDay));
  vec3 shine = mix((near * 2.3 + uHue * vec3(.16, .23, .46)) * (.30 + 1.25 * k1 * k1 + .95 * k2 * k2 * k2) + vec3(.85, .95, 1.) * .5 * k1 * k1 * k1, vec3(1.), uDay);
  c = mix(c + shine * (line * .95 + lip * lip * .32) * (1. - uDay), mix(c, shine, clamp(line * .95 + lip * lip * .55 * k1, 0., 1.)), uDay);
  c -= uDay * vec3(.20, .16, .05) * lip * lip * k2 * .55;

  float f = clamp(d / max(length(off), 1e-4), 0., 1.);
  vec3 wall = sky(uv - lean * .16 * aspect, 2.4);
  wall = mix(wall * mix(2.1, 1.1, f) + uHue * (vec3(.07, .11, .26) + vec3(.55, .75, 1.) * .35 * pow(1. - f, 6.)), mix(wall, uHue * vec3(.78, .84, 1.), .35) * mix(1.02, .90, f), uDay);
  o = vec4(mix(wall, c, face), 1.) * cover * alpha;
}`;
