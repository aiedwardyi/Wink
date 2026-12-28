import type { Message } from "@/state/store-types";
import { speakable } from "../../../server/tts/speech-text";
import { MAX_FAILURES } from "../big-upload";

/** Stays under the 30 s after which the PC drops a reading nobody asks for. */
const RETRY_MS = [1000, 2000, 4000, 8000];

export interface Reading {
  thread: string;
  message: string;
  name: string;
  picture?: string;
  text: string;
  room?: boolean;
}

export function readingFor(row: Message, thread: string, name: string, picture?: string, live = false): Reading | undefined {
  if (live || row.placeholder || row.kind !== "text" || !row.text) return;
  const joined = thread.match(/^\/api\/joined\/rooms\/([\w-]+)$/);
  if (row.author ? row.author.kind !== "bot" : row.role !== "bot") return;
  if (!joined && row.role !== "bot" && !row.roomEntryId) return;
  if (!/[\p{L}\p{N}]/u.test(row.text)) return;
  return { thread: joined?.[1] ?? thread, message: row.id, name, picture, room: Boolean(joined), text: row.text };
}

type Problem = "download" | "memory" | "length" | "busy" | "failed";
interface Playback extends Reading {
  paused: boolean;
  ready: boolean;
  waiting?: boolean;
  position: number;
  duration: number;
  progress?: number;
  error?: Problem;
}

let state: Playback | null = null;
let audio: HTMLAudioElement | undefined;
let timer: number | undefined;
let request: string | undefined;
let seekTo: ((seconds: number) => void) | undefined;
let channel: BroadcastChannel | undefined;
const watchers = new Set<() => void>();
export function subscribeReading(fn: () => void) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}
export const currentReading = () => state;
function show(next: Playback | null) {
  state = next;
  for (const fn of watchers) fn();
}
function update(changes: Partial<Playback>) {
  if (state) show({ ...state, ...changes });
}

export function pauseReading() {
  audio?.pause();
  update({ paused: true });
}
export function resumeReading() {
  const player = audio;
  if (!player) return;
  update({ paused: false });
  if (!player.getAttribute("src")) return;
  void player.play().catch(() => { if (player === audio) pauseReading(); });
}
export function replay() {
  if (!audio) return;
  const next = Math.max(0, audio.currentTime - 10);
  audio.currentTime = next;
  if (state) update({ position: next });
}
export function seekReading(seconds: number) {
  seekTo?.(seconds);
}

function otherSound(event: Event) {
  if (event.target instanceof HTMLMediaElement && event.target !== audio && !event.target.muted) pauseReading();
}
const actions = { play: resumeReading, pause: pauseReading, seekbackward: replay, stop: closeReading };
function mediaSession(item?: Reading) {
  const session = navigator.mediaSession;
  if (!session) return;
  for (const key of ["play", "pause", "seekbackward", "stop"] as const) {
    try { session.setActionHandler(key, item ? actions[key] : null); } catch { /* optional device action */ }
  }
  try {
    const image = item?.picture;
    const artwork = image && (/^\/(?!\/)/.test(image) || image.startsWith("data:image/")) ? [{ src: image }] : [];
    session.metadata = item ? new MediaMetadata({
      artist: item.name, title: speakable(item.text).slice(0, 92), artwork,
    }) : null;
  } catch { /* metadata is optional in older browsers */ }
}

export function closeReading() {
  const player = audio;
  if (player) {
    audio = undefined;
    seekTo = undefined;
    clearTimeout(timer);
    document.removeEventListener("play", otherSound, true);
    window.removeEventListener("pagehide", closeReading);
    const url = request;
    request = undefined;
    player.pause();
    player.removeAttribute("src");
    player.load();
    if (url) void fetch(url, {method: "DELETE", keepalive: true}).catch(() => {});
    mediaSession();
  }
  show(null);
}

function problem(error: string): Problem {
  return error === "download" || error === "memory" || error === "length" || error === "busy" ? error : "failed";
}

export function playReading(item: Reading) {
  closeReading();
  if (window.BroadcastChannel) {
    channel ??= new BroadcastChannel("wink-reading");
    channel.onmessage = closeReading;
    channel.postMessage("stop");
  }
  const query = new URLSearchParams({ thread: item.thread, message: item.message });
  if (item.room) query.set("room", "1");
  const url = "/api/tts/read/" + crypto.randomUUID() + "?" + query;
  const player = new Audio();
  audio = player;
  request = url;
  show({ ...item, paused: false, ready: false, position: 0, duration: 0 });
  function fail(reason: string) {
    if (audio !== player || !state) return;
    const failed = state;
    closeReading();
    show({ ...failed, error: problem(reason), paused: true });
  }
  let position = 0, reconnecting = false, seeking = false, failures = 0;
  let duration: number | undefined;
  seekTo = (seconds: number) => {
    if (audio !== player || !state?.ready) return;
    const limit = duration ?? (Number.isFinite(player.duration) ? player.duration : state.duration);
    if (!(limit > 0)) return;
    const target = Math.max(0, Math.min(limit, seconds));
    position = target;
    seeking = true;
    update({ position: target });
    if (player.getAttribute("src")) {
      const mediaLimit = Number.isFinite(player.duration) && player.duration > 0 ? player.duration : limit;
      player.currentTime = Math.min(target, mediaLimit);
    }
  };
  function reconnect() {
    if (audio !== player || reconnecting) return;
    if (player.error && player.error.code === MediaError.MEDIA_ERR_DECODE) return fail("failed");
    reconnecting = true;
    if (!seeking) position = player.currentTime || state?.position || position;
    clearTimeout(timer);
    timer = window.setTimeout(poll, 1000);
  }
  async function poll(start = false) {
    let wait = 350;
    try {
      const response = await fetch(url + (start ? "&start&wait" : "&status&wait"), { cache: "no-store" });
      const info = await response.json();
      if (audio !== player) return;
      if (info.error || !response.ok) return fail(info.error);
      failures = 0;
      if (info.length) {
        duration = info.duration;
        reconnecting = false;
        const paused = state?.paused;
        player.onloadedmetadata = () => {
          if (position && audio === player) player.currentTime = position;
          player.onloadedmetadata = null;
        };
        player.src = url + "&audio";
        update({progress:undefined});
        if (!paused) void player.play().catch(error => {
          if (audio !== player || state?.paused) return;
          if (error.name === "NotAllowedError") pauseReading();
          else reconnect();
        });
        return;
      }
      update({ progress: info.progress });
    } catch {
      // One that plays already keeps its place until the PC is back.
      if (++failures >= MAX_FAILURES && !state?.ready) return fail("failed");
      wait = RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;
    }
    if (audio === player) timer = window.setTimeout(poll, wait);
  }
  player.onseeking = () => {
    if (audio !== player || !state?.ready) return;
    seeking = true;
    update({ waiting: true });
  };
  player.onwaiting = () => {
    if (audio === player && state?.ready && !state.paused) update({ waiting: true });
  };
  player.onseeked = () => {
    if (audio !== player) return;
    seeking = false;
    position = player.currentTime;
    update({ position: player.currentTime, waiting: false });
  };
  player.onplaying = () => {
    if (audio !== player) return;
    clearTimeout(timer);
    seeking = false;
    update({ ready: true, progress: undefined, paused: false, waiting: false });
  };
  player.onpause = () => { if (audio === player && !player.error && !reconnecting) update({ paused: true, waiting: false }); };
  // A browser may estimate a variable bitrate stream from its first few frames.
  player.onprogress = () => {
    if (duration || player !== audio || reconnecting || !state?.ready) return;
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      try {
        const info = await (await fetch(url+"&status",{cache:"no-store"})).json();
        if (audio === player && info.duration) {
          duration = info.duration;
          update({duration:info.duration});
        }
      } catch { /* Media requests can resume on their own. */ }
    }, 500);
  };
  player.ontimeupdate = player.ondurationchange = () => {
    if (audio !== player) return;
    update({ position: seeking ? position : player.currentTime, duration: duration ?? (Number.isFinite(player.duration) ? player.duration : 0) });
  };
  player.onended = () => { if (audio === player) closeReading(); };
  player.onerror = reconnect;
  document.addEventListener("play", otherSound, true);
  window.addEventListener("pagehide", closeReading);
  mediaSession(item);
  void poll(true);
}
