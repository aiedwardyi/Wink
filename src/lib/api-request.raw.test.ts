import { afterEach, expect, it, vi } from "vitest";
import { request } from "./api-request";
import { applyLocale } from "./i18n";
import { en, ko } from "./i18n-catalog";

afterEach(() => { vi.unstubAllGlobals(); applyLocale("en"); });

type Answer = { error?: string; code?: string; bot?: string; message?: { id: string }; answer?: { id: string } };

const answer = (status: number, body: Answer, statusText?: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, statusText })));

const edit = () => request("/api/bots/b1/messages/m1/edit", { method: "POST" });

const failure = async () => {
  try {
    await edit();
  } catch (cause) {
    if (cause instanceof Error) return cause;
  }
  throw new Error("expected the request to fail");
};

it("throws the calm line with the service's words kept in raw", async () => {
  answer(409, { error: "the bot is working - stop it before editing", code: "BOT_BUSY", bot: "b1" });
  const error = await failure();
  expect(error.message).toBe("The bot is busy right now. Stop it or let it finish, then edit.");
  expect(error).toMatchObject({ raw: "the bot is working - stop it before editing", code: "BOT_BUSY", bot: "b1", status: 409 });
});

it("speaks the viewer's language", async () => {
  applyLocale("ko");
  answer(404, { error: "no such bot" });
  const error = await failure();
  expect(error.message).toBe("그 봇은 이제 없어요. 삭제되거나 옮겨졌을 수 있어요.");
  expect(error).toMatchObject({ raw: "no such bot", status: 404 });
});

it("gives unlisted words and a bare status the shared line", async () => {
  answer(400, { error: "body must be a JSON object" });
  expect(await failure()).toMatchObject({ message: en["errors.request"], raw: "body must be a JSON object", status: 400 });
  applyLocale("ko");
  answer(500, {}, "Internal Server Error");
  expect(await failure()).toMatchObject({ message: ko["errors.request"], raw: "500 Internal Server Error", status: 500 });
});

it("keeps the conflict, INTERNAL_ERROR and NOT_FOUND answers as they were", async () => {
  answer(409, { error: "question already settled", message: { id: "m1" }, answer: { id: "a1" } });
  expect(await failure()).toMatchObject({ message: "This question was already answered.", raw: "question already settled", conflict: { message: { id: "m1" }, answer: { id: "a1" } } });
  answer(500, { error: "boom", code: "INTERNAL_ERROR" });
  const internal = await failure();
  expect(internal.message).toBe(en["errors.request"]);
  expect(internal).not.toHaveProperty("raw");
  answer(404, { error: "gone", code: "NOT_FOUND" });
  const missing = await failure();
  expect(missing.message).toBe(en["errors.notFound"]);
  expect(missing).not.toHaveProperty("raw");
});
