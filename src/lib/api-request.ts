import { ConnectionError } from "./error-text";
import { t } from "./i18n";
import { ServerError } from "./server-error-text";
import { leaveSignedOut, SIGNED_OUT } from "./signed-out";

const CLIENT_KEY = "wink.client";
const CLIENT_NAME = /^wink\.client:([0-9a-f]{32})$/;
let client: string | undefined;

/** This tab's own id: the server lets only the tab that started a sign-in answer or cancel it.
 * The window name and session storage both belong to one tab and survive its reloads; the name needs no storage. */
export function clientId(): string {
  if (client) return client;
  try { client = CLIENT_NAME.exec(window.name)?.[1] ?? /^[0-9a-f]{32}$/.exec(sessionStorage.getItem(CLIENT_KEY) ?? "")?.[0]; } catch { /* storage blocked */ }
  client ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  try {
    if (!window.name || CLIENT_NAME.test(window.name)) window.name = `wink.client:${client}`;
    sessionStorage.setItem(CLIENT_KEY, client);
  } catch { /* storage blocked: the window name still holds it */ }
  return client;
}

const reads = new Set<AbortController>();

/** A read from before the page slept may never answer, and a phone page has only six connections. Asking again frees the one it holds. */
export function askReadsAgain(): void {
  for (const read of reads) read.abort();
}

/** `ask` with a signal that askReadsAgain cuts; the caller only sees the answer of the last try. Writes go out once. */
export async function repeatRead<T>(init: RequestInit | undefined, ask: (init?: RequestInit) => Promise<T>): Promise<T> {
  if ((init?.method ?? "GET") !== "GET") return ask(init);
  const read = new AbortController();
  const stopped = init?.signal;
  const stop = () => read.abort(stopped?.reason);
  if (stopped?.aborted) stop();
  stopped?.addEventListener("abort", stop);
  reads.add(read);
  const cut = () => read.signal.aborted && !stopped?.aborted;
  try {
    const answer = await ask({ ...init, signal: read.signal });
    if (!cut()) return answer;
  } catch (error) {
    if (!cut()) throw error;
  } finally {
    reads.delete(read);
    stopped?.removeEventListener("abort", stop);
  }
  return repeatRead(init, ask);
}

export async function fetchResponse(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(path, { headers: { "content-type": "application/json", "x-wink-client": clientId() }, ...init });
  } catch (cause) {
    if (cause instanceof TypeError) throw new ConnectionError();
    throw cause;
  }
}

export async function responseBody(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    if (res.status >= 500) throw new ConnectionError();
    return {};
  }
}

/** onResponse runs once the headers are in, while the body may still be arriving. */
export function request(path: string, init?: RequestInit, onResponse?: () => void): Promise<any> {
  return repeatRead(init, (each) => requestOnce(path, each, onResponse));
}

async function requestOnce(path: string, init?: RequestInit, onResponse?: () => void): Promise<any> {
  const res = await fetchResponse(path, init);
  onResponse?.();
  const body = await responseBody(res);
  if (!res.ok) {
    if (res.status === 401 && body?.code === SIGNED_OUT) void leaveSignedOut();
    if (body?.code === "INTERNAL_ERROR") throw new Error(t("errors.request"));
    if (body?.code === "NOT_FOUND") throw new Error(t("errors.notFound"));
    const error = new ServerError(String(body?.error ?? `${res.status} ${res.statusText}`));
    if (res.status === 409 && body?.message) error.conflict = { message: body.message, answer: body.answer };
    if (typeof body?.code === "string") error.code = body.code;
    if (typeof body?.bot === "string") error.bot = body.bot;
    if (typeof body?.file === "string") error.file = body.file;
    error.status = res.status;
    throw error;
  }
  return body;
}
