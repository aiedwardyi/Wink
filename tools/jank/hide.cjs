// electron -r: every window stays invisible, unfocusable and muted (the verify-probe guard), sized 1440x900.
const { app, session } = require("electron");
if (process.env.JANK_HIDDEN_CJS) require(process.env.JANK_HIDDEN_CJS);
for (const [name, value] of [["mute-audio"], ["disable-features", "CalculateNativeWinOcclusion"], ["disable-backgrounding-occluded-windows"], ["disable-renderer-backgrounding"], ["disable-background-timer-throttling"]]) app.commandLine.appendSwitch(name, value);
const width = Number(process.env.JANK_WIDTH || 1440);
const height = Number(process.env.JANK_HEIGHT || 900);
function guard(win) {
  const real = Object.fromEntries(["setOpacity", "setPosition", "setBounds", "setContentSize", "showInactive"].map((name) => [name, win[name].bind(win)]));
  const park = () => { real.setOpacity(0); real.setPosition(-32000, -32000); };
  win.setSkipTaskbar(true);
  win.setFocusable(false);
  win.setIgnoreMouseEvents(true);
  park();
  real.setContentSize(width, height);
  const show = () => { park(); real.showInactive(); };
  for (const name of ["show", "showInactive", "restore"]) win[name] = show;
  for (const name of ["focus", "moveTop", "setAlwaysOnTop", "flashFrame", "maximize", "setFullScreen", "setFocusable", "setSkipTaskbar", "setIgnoreMouseEvents", "center", "setSize", "setContentSize", "setMinimumSize"]) win[name] = () => {};
  win.setOpacity = () => real.setOpacity(0);
  win.setPosition = () => real.setPosition(-32000, -32000);
  win.setBounds = () => park();
  win.webContents.setAudioMuted(true);
}
// The pane memory guard sizes each pane for a real agent CLI (~0.6 GB each); these panes run a 40 MB stub, so on this shared PC it would refuse the 10 the load needs.
const os = require("os");
const realFreemem = os.freemem;
if (Number(process.env.JANK_PANE_FREE_GB) > 0) os.freemem = () => (/terminal-host\.mjs/.test(new Error().stack ?? "") ? Number(process.env.JANK_PANE_FREE_GB) * 1024 ** 3 : realFreemem());
// Packaged builds bind the server token to the app origin in main (local-api-auth.mjs); dev builds expect the vite proxy to add it.
const token = process.env.OMB_COMMS_TOKEN;
const origin = `http://127.0.0.1:${process.env.OMB_PORT}`;
function withAuth(details, headers) {
  let url;
  try { url = new URL(details.url); } catch { return headers; }
  if (!token || url.origin !== origin || !url.pathname.startsWith("/api/")) return headers;
  if (Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) return headers;
  return { ...headers, Authorization: `Bearer ${token}` };
}
app.whenReady().then(() => {
  const webRequest = session.defaultSession.webRequest;
  let owner = webRequest;
  while (owner && !Object.prototype.hasOwnProperty.call(owner, "onBeforeSendHeaders")) owner = Object.getPrototypeOf(owner);
  const original = owner.onBeforeSendHeaders;
  owner.onBeforeSendHeaders = function (...args) {
    const listener = args.at(-1);
    if (typeof listener === "function") args[args.length - 1] = (details, callback) => listener(details, (response = {}) => callback({ ...response, requestHeaders: withAuth(details, response.requestHeaders ?? details.requestHeaders) }));
    return original.apply(this, args);
  };
  webRequest.onBeforeSendHeaders((_details, callback) => callback({}));
  process.stderr.write(`jank: api auth bound to ${origin}\n`);
});
app.on("browser-window-created", (_event, win) => guard(win));
app.on("web-contents-created", (_event, contents) => contents.setAudioMuted(true));
