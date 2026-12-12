import { request } from "node:http";

// Small loopback frames on the existing keep-alive connections. Never redirect
// credentials or replay a POST on a broken connection.
export async function postJob(url: string, token: string, payload: unknown, timeout: number, grant?: string, transport?: typeof fetch) {
  const headers = { authorization: "Bearer " + token, "content-type": "application/json", ...(grant ? { "x-job-grant": grant } : {}) };
  const body = JSON.stringify(payload);
  const signal = AbortSignal.timeout(timeout);
  if (transport && transport !== fetch) {
    const response = await transport(url, { method: "POST", redirect: "error", headers, body, signal });
    return { ok: response.ok, data: await response.json() };
  }
  return new Promise<{ ok: boolean; data: unknown }>((resolve, reject) => {
    const call = request(url, { method: "POST", headers, signal }, response => {
      let json = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        json += chunk;
        if (json.length > 512 * 1024) response.destroy(new Error("Job response too large"));
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve({ ok: response.statusCode === 200, data: JSON.parse(json) }); }
        catch (error) { reject(error); }
      });
    });
    call.on("error", reject);
    call.end(body);
  });
}
