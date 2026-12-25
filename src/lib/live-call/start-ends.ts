// The steps of a call's start that would otherwise wait for good.
import { ConnectionError } from "../error-text";

const MIC_MS = 15_000;
const TOKEN_MS = 30_000;

export class MicStuck extends Error {
  override name = "MicStuck";
}

/** Counts only once the browser may open the microphone: the person can take their time with its question. */
export async function micOpens<T>(opening: Promise<T>): Promise<T> {
  let access: PermissionStatus | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const stuck = new Promise<never>((_, reject) => {
    const count = () => {
      clearTimeout(timer);
      if (!over && access?.state === "granted") timer = setTimeout(() => reject(new MicStuck()), MIC_MS);
    };
    // SAFETY: lib.dom leaves "microphone" out of PermissionName; a browser that does too rejects.
    void globalThis.navigator?.permissions?.query({ name: "microphone" as PermissionName }).then((status) => {
      access = status;
      status.onchange = count;
      count();
    }, () => {});
  });
  try {
    return await Promise.race([opening, stuck]);
  } finally {
    over = true;
    clearTimeout(timer);
    if (access) access.onchange = null;
  }
}

export async function tokenArrives<T>(asking: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ConnectionError()), TOKEN_MS); });
  try {
    return await Promise.race([asking, late]);
  } finally {
    clearTimeout(timer);
  }
}
