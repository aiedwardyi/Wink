import { flowScene, type FlowSpec } from "./flow";

const PERIOD = 12;
const CALM = 0.49;

/** The light as the start page's glass has to know it, while that page is around. */
export const waveLight = { seconds: 0, lamp: CALM };

export const astra = {
  colors: {},
  period: PERIOD,
  density: (width, height) => Math.min(devicePixelRatio, 2560 / width, 1440 / height),
  uniforms(gl, program, api) {
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    const phase = uniform("phase");
    const dark = uniform("dark");
    const px = uniform("px");
    const stretch = uniform("shape");
    const lamp = uniform("lamp");
    const dial = api.layer.hasAttribute("data-dial-wave");
    gl.uniform1f(uniform("dial"), dial ? 1 : 0);
    gl.uniform1f(uniform("shine"), 0);
    let dim = CALM;
    let goal = CALM;
    let rush = 0;
    let ahead = 0;
    let time = 0;
    let before = -1;
    return (seconds) => {
      const { width, height } = gl.canvas;
      const scale = Math.max(1, Math.min(1.52, 1.35 * height / width));
      gl.uniform1f(stretch, scale);
      gl.uniform1f(px, 0.94 * scale / height);
      gl.uniform1f(dark, (dial ? api.layer.dataset.dialWave : api.skin()) === "astra-dark" ? 1 : 0);
      // The start page has its words at the left, so the dim spot moves there, and the wave rushes on the way in and back.
      const dt = (api.time() - time) / 1000;
      const { lamp: to = CALM } = api.layer.dataset;
      if (Number(to) !== goal) {
        goal = Number(to);
        rush = 5;
        if (before < 0) ahead = 4.2;
      }
      dim = api.reduced() || before < 0 ? goal : dim + (goal - dim) * (1 - Math.exp(-dt / 0.3));
      rush *= Math.exp(-dt / 0.32);
      if (before >= 0) ahead = (ahead + (seconds - before + PERIOD) % PERIOD * rush) % PERIOD;
      time = api.time();
      before = seconds;
      const now = (seconds + ahead) % PERIOD;
      gl.uniform1f(lamp, dim);
      gl.uniform1f(phase, now * (2 * Math.PI / PERIOD));
      if (api.layer.dataset.lamp) Object.assign(waveLight, { seconds: now, lamp: dim });
    };
  },
  vertex: `
    attribute vec2 a;
    varying vec2 uv;
    void main(){
      uv=vec2(a.x*.5+.5,.5-.5*a.y);
      gl_Position=vec4(a,0.,1.);
    }`,
  frag: `
    precision highp float;
    varying vec2 uv;
    uniform float phase, dark, shine, dial, px, shape, lamp, open;
    float bell(float t){return exp2(-1.44*t*t);}
    float above(float v,float w){return 1.-smoothstep(-w,w,v);}
    vec3 tone(vec3 day,vec3 night){return mix(day,night,dark);}
    void main(){
      float x=uv.x;
      float y=(uv.y-.53)*shape+.53;
      float t=phase+.40;
      float side=smoothstep(.04,.52,abs(x-lamp));
      float room=mix(.19+.81*side,1.,open);
      float sweep=x+.053*sin(6.283*x-.53)+.023*sin(6.283*x-t-.30);
      // The back, middle and foreground follow long curves with a shared
      // direction. Lower harmonics carry the color through the bends.
      float rear=.436+.178*sin(4.95*sweep-.60)+.082*sin(5.5*x-t-.48);
      float mid=.418+.217*sin(5.18*sweep-1.24)+.078*sin(5.81*x-t+1.40);
      float fore=.636+.086*sin(5.7*x-.64)+.062*sin(4.90*x-t+2.79);
      float a=y-rear,b=y-mid,c=y-fore;
      float travel=.5+.5*cos(6.283*x-t+1.4);
      float flash=pow(travel,4.);
      float ice=.5+.5*cos(4.7*x-t+2.37);
      vec3 base=tone(mix(vec3(.974,.98,.992),vec3(1.),dial),vec3(.043,.055,.098));
      vec3 sky=tone(vec3(.68,.87,1.),vec3(.10,.55,1.));
      vec3 blue=tone(vec3(.24,.48,1.),vec3(.04,.30,.99));
      vec3 indigo=tone(vec3(.42,.39,.97),vec3(.31,.16,.94));
      vec3 orchid=tone(vec3(.90,.68,.97),vec3(.51,.27,.84));
      vec3 frost=tone(vec3(1.),vec3(.64,.93,1.));
      vec3 pearl=tone(vec3(1.,.87,.82),vec3(.72,.54,1.));
      vec3 color=mix(base,mix(indigo,sky,ice),.18*room*bell((a+.018)/.28));
      // Distant lavender arc with a warm reflection on the high side.
      float sheen=bell((a-.045)/.064);
      vec3 back=mix(mix(orchid,indigo,.68),pearl,sheen*(.88-.40*dark));
      color=mix(color,back,(.37+.30*travel)*bell((a-.038)/.146)*smoothstep(-.046,.018,a));
      color=mix(color,mix(frost,pearl,travel),(.32-.09*dark)*bell(a/.048));
      // A wide, translucent blue surface. The rim rides the surface exactly.
      float thickness=.11+.052*ice+.029*sin(5.9*x-t-.24);
      float u=b/thickness;
      vec3 body=mix(indigo,blue,.10+.84*ice);
      body=mix(body,sky,.90*bell((u-.05)/.43));
      body=mix(body,orchid,.74*bell((u-1.12)/.39));
      body=mix(body,base,.63*smoothstep(.87,1.90,u));
      color=mix(color,sky,.29*bell((b+.014)/.079));
      color=mix(color,body,(.95-.11*dark)*smoothstep(-px,px,b)*bell((u-.45)/1.12));
      color=mix(color,frost,(.94-.16*dark+.06*ice)*bell(b/(.0008+px)));
      color=mix(color,frost,(.32+.40*ice)*bell((u-.05)/.21));
      color=mix(color,pearl,.66*bell((u-1.10)/.32)*(.35+.65*travel));
      float turn = mid + thickness*(1.10 + .49*sin(6.15*x-t-.47));
      float f = y-turn;
      vec3 underside=mix(indigo,blue,1.-ice);
      float crest=smoothstep(.05,.67,travel);
      color=mix(color,underside,(.26+.28*ice)*bell((f-.024)/.088)*smoothstep(-px,px,f));
      color=mix(color,mix(pearl,frost,ice),(.60-.31*dark)*bell((f+.011)/.038)*above(f,px));
      color=mix(color,frost,(.14+.32*crest)*bell(f/(px+.0003)));
      // The last sheet tapers across the previous one, with no ribbing.
      vec3 lip=mix(mix(sky,orchid,.7),frost,ice);
      color=mix(color,lip,.20*bell(c/.057));
      vec3 edge=mix(blue,orchid,.2+.38*travel);
      vec3 front=mix(base,edge,(.36-.13*dark)*bell((c-.05)/.11));
      front=mix(front,lip,(.93-.45*dark)*bell(c/.046));
      color=mix(color,front,smoothstep(-px,px,c));
      color=mix(color,frost,(.61-.16*dark)*bell(c/(.0005+px)));
      color=mix(color,frost,(.22*flash+shine*.38*flash)*bell(b/.067)*above(c,.025));
      float fade=smoothstep(.015,.22,uv.y)*above(uv.y-.805,.165);
      color=mix(base,color,fade*room*(1.+.05*dial-.14*dark));
      // A subpixel static dither prevents flat steps on eight-bit panels.
      float noise=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))-.5;
      gl_FragColor=vec4(color+noise*(.87/255.)*fade,1.);
    }`,
} satisfies FlowSpec;

export default flowScene(astra);
