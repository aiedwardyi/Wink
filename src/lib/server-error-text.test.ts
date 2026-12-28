import { afterEach, describe, expect, it } from "vitest";
import { applyLocale } from "./i18n";
import { en, ko } from "./i18n-catalog";
import { ServerError, serverErrorText, serverWords } from "./server-error-text";

afterEach(() => applyLocale("en"));

// The service's words, with built parts filled in, and their calm English and Korean lines.
const OWN: [string, string, string][] = [
  ["That routine does not exist", "That alarm isn't here anymore. It may have been deleted.", "그 알람은 이제 없어요. 삭제됐을 수 있어요."],
  ["forbidden: loopback host required", "This device can't do that. You can do it on the PC itself.", "이 기기에서는 할 수 없는 작업이에요. PC에서 직접 해 주세요."],
  ["forbidden: cross-origin request", "This device can't do that. You can do it on the PC itself.", "이 기기에서는 할 수 없는 작업이에요. PC에서 직접 해 주세요."],
  ["unauthorized", "This device needs to connect to Wink again.", "이 기기를 Wink에 다시 연결해야 해요."],
  ["forbidden", "This device can't do that. You can do it on the PC itself.", "이 기기에서는 할 수 없는 작업이에요. PC에서 직접 해 주세요."],
  ["Wink couldn't reach your PC. Check your connection.", "Wink couldn't reach your PC. Check your connection.", "Wink에서 PC에 연결하지 못했어요. 인터넷 연결을 확인해 주세요."],
  ["terminal bridge URL is invalid", "The terminal isn't answering right now. Wink is reconnecting.", "지금은 터미널이 응답하지 않아요. 다시 연결하고 있어요."],
  ["credential-rejected", "The service didn't accept this key. Check it and try again.", "서비스에서 이 키를 받지 않았어요. 확인한 뒤 다시 해 보세요."],
  ["Could not reach Google: fetch failed", "Couldn't reach Google. Check your internet and try again.", "Google에 연결하지 못했어요. 인터넷을 확인한 뒤 다시 해 보세요."],
  ["Google refused the call token (400 INVALID_ARGUMENT): Request contains an invalid argument.", "Google couldn't use these call settings.", "Google에서 이 통화 설정을 사용할 수 없어요."],
  ["Google refused the call token (400 INVALID_ARGUMENT): API key not valid. Please pass a valid API key.", "Google didn't accept the saved Gemini key. You can paste a new key in Settings > AI apps.", "Google에서 저장된 Gemini 키를 받지 않았어요. 설정 > AI 앱에서 새 키를 붙여 넣을 수 있어요."],
  ["Google refused the call token (403 PERMISSION_DENIED): Generative Language API has not been used in project 4127 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=4127 then retry.", "Turn on Google's AI service for this project.", "이 프로젝트에서 Google AI 서비스를 켜야 해요."],
  ["Google refused the call token (503)", "Google didn't start the call. Try again in a moment.", "Google에서 통화를 시작하지 못했어요. 잠시 후 다시 해 보세요."],
  ["listing voices failed (429): too_many_concurrent_requests", "Too many voice requests arrived at once.", "음성 요청이 한꺼번에 몰렸어요."],
  ["listing voices failed (402): payment_required", "ElevenLabs says this account is out of credit.", "ElevenLabs 계정의 크레딧을 다 썼어요."],
  ["ElevenLabs rejected that key. If it's a restricted key, give it the Voices and Text to Speech permissions \u2014 or paste an unrestricted one.",
    "ElevenLabs rejected that key. If it's a restricted key, give it the Voices and Text to Speech permissions, or paste an unrestricted one.",
    "ElevenLabs에서 이 키를 받지 않았어요. 권한이 제한된 키라면 Voices와 Text to Speech 권한을 켜거나, 제한 없는 키를 붙여 넣어 주세요."],
  ["no such bot", "That bot isn't here anymore. It may have been deleted or moved.", "그 봇은 이제 없어요. 삭제되거나 옮겨졌을 수 있어요."],
  ["question already settled", "This question was already answered.", "이미 답한 질문이에요."],
  ["A question opened in the terminal first", "A question opened in the terminal first. Answer it, then send again.", "터미널에 질문이 먼저 떴어요. 답한 뒤 다시 보내 주세요."],
  ["the bot switched tasks before it could receive the message", "The bot switched tasks before your message arrived. Send it again.", "메시지가 닿기 전에 봇이 작업을 바꿨어요. 다시 보내 주세요."],
  ["the bot is working - stop it before editing", "The bot is busy right now. Stop it or let it finish, then edit.", "봇이 지금 일하는 중이에요. 멈추거나 끝난 뒤에 고쳐 주세요."],
  ["this bot is running a routine in another conversation", "This bot is busy with an alarm in another chat. Try again when it's done.", "이 봇은 다른 대화에서 알람을 처리하는 중이에요. 끝난 뒤에 다시 해 보세요."],
  ["this bot is working - let it finish before starting a task", "The bot is busy right now. Let it finish, then start the task.", "봇이 지금 일하는 중이에요. 끝난 뒤에 작업을 시작해 주세요."],
  ["this bot is working - stop it before switching tasks", "The bot is busy right now. Stop it or let it finish, then switch tasks.", "봇이 지금 일하는 중이에요. 멈추거나 끝난 뒤에 작업을 바꿔 주세요."],
  ["this workspace is limited to 100 bots", "This workspace is full. Remove a bot to add a new one.", "이 작업 공간은 꽉 찼어요. 새 봇을 넣으려면 하나를 빼 주세요."],
  ["conflict", "This changed somewhere else at the same time. Refresh and try again.", "다른 곳에서 동시에 바뀌었어요. 새로 고친 뒤 다시 해 보세요."],
  ["no such room", "That group isn't here anymore.", "그 그룹은 이제 없어요."],
  ["not found", "That page is no longer available. Refresh Wink and try again.", "그 화면은 이제 없어요. Wink를 새로 고친 뒤 다시 해 보세요."],
  ["terminal bridge must be a loopback HTTP endpoint", "The terminal isn't answering right now. Wink is reconnecting.", "지금은 터미널이 응답하지 않아요. 다시 연결하고 있어요."],
  ["no such routine", "That alarm isn't here anymore. It may have been deleted.", "그 알람은 이제 없어요. 삭제됐을 수 있어요."],
  ["this task is running — stop it first", "This task is still running. Stop it first, then try again.", "이 작업이 아직 진행 중이에요. 먼저 멈춘 뒤 다시 해 주세요."],
  ["a bot keeps at least one task", "A bot needs at least one task, so this one can't be removed.", "봇에는 작업이 하나 이상 있어야 해서 이 작업은 지울 수 없어요."],
  ["no Google photo to use", "Your Google account doesn't have a photo to use.", "Google 계정에 쓸 사진이 없어요."],
  ["provider settings are already being updated", "These settings are still saving. Try again in a moment.", "설정을 아직 저장하는 중이에요. 잠시 후 다시 해 보세요."],
  ["stop Local VM turns and setup actions before changing the Local VM isolation mode", "Stop what's running in the Local VM first, then change this setting.", "먼저 Local VM에서 실행 중인 작업을 멈춘 뒤 이 설정을 바꿔 주세요."],
  ["voice utterances are limited to 500 characters", "That's too long to say out loud in one go. Try a shorter message.", "한 번에 말하기엔 너무 길어요. 조금 짧게 해 주세요."],
  ["Google returned no call token", "Google didn't start the call. Try again in a moment.", "Google에서 통화를 시작하지 못했어요. 잠시 후 다시 해 보세요."],
  ["Could not read git", "Couldn't read this folder's change history. Try again in a moment.", "이 폴더의 변경 기록을 읽지 못했어요. 잠시 후 다시 해 보세요."],
  ["Could not read the diff", "Couldn't show the changes. Try again in a moment.", "바뀐 내용을 보여 주지 못했어요. 잠시 후 다시 해 보세요."],
  ["translation unavailable", "Translation isn't available right now. Try again later.", "지금은 번역을 쓸 수 없어요. 나중에 다시 해 보세요."],
  ["terminal bridge unreachable", "The terminal isn't answering right now. Wink is reconnecting.", "지금은 터미널이 응답하지 않아요. 다시 연결하고 있어요."],
  ["terminal bridge unavailable", "The terminal isn't answering right now. Wink is reconnecting.", "지금은 터미널이 응답하지 않아요. 다시 연결하고 있어요."],
  ["The wake chat is no longer available", "That chat isn't available anymore.", "그 대화는 이제 열 수 없어요."],
  ["Choose a Google Drive folder first", "Choose a Google Drive folder first.", "먼저 Google Drive 폴더를 골라 주세요."],
  ["Manage devices on this PC", "Devices can only be managed on the PC itself. Open Wink there to do this.", "기기는 PC에서만 관리할 수 있어요. PC에서 Wink를 열어 주세요."],
  ["PC is no longer listed", "That PC isn't in your list anymore.", "그 PC는 이제 목록에 없어요."],
  ["Only an offline PC can be removed", "This PC is still online, so it can't be removed yet. Quit Wink on that PC first.", "이 PC가 아직 연결돼 있어서 지금은 뺄 수 없어요. 그 PC에서 Wink를 먼저 종료해 주세요."],
  ["This PC cannot hold a removal yet", "This PC can't remove other PCs yet. Try again after updating Wink here.", "이 PC에서는 아직 다른 PC를 뺄 수 없어요. 여기서 Wink를 업데이트한 뒤 다시 해 보세요."],
  ["Update engines on this PC", "AI apps can only be updated on the PC itself. Open Wink there to update.", "AI 앱은 PC에서만 업데이트할 수 있어요. PC에서 Wink를 열어 주세요."],
  ["Add a Gemini key to call.", "Calls need a Gemini key. You can add one in Settings > AI apps.", "통화하려면 Gemini 키가 필요해요. 설정 > AI 앱에서 추가할 수 있어요."],
  ["Could not list the files", "Couldn't show the files here. Try again in a moment.", "파일 목록을 불러오지 못했어요. 잠시 후 다시 해 보세요."],
  ["File is outside the working folder", "This file is outside the bot's folder, so it can't open here.", "이 파일은 봇 폴더 밖에 있어서 여기서 열 수 없어요."],
];

const SHARED = [
  "method not allowed",
  "invalid topic name",
  "internal error",
  "invalid setup.defaultResponder",
  "invalid default responder",
  "invalid receipt",
  "invalid job",
  "invalid push subscription",
  "Invalid instance id",
  "invalid room",
  "500 Internal Server Error",
];

describe("server error text", () => {
  it.each(OWN)("gives %j its own calm line", (raw, english, korean) => {
    expect(serverErrorText(raw)).toBe(english);
    applyLocale("ko");
    expect(serverErrorText(raw)).toBe(korean);
  });

  it.each(SHARED)("gives %j the shared line", (raw) => {
    expect(serverErrorText(raw)).toBe(en["errors.request"]);
    applyLocale("ko");
    expect(serverErrorText(raw)).toBe(ko["errors.request"]);
  });

  it("keeps the service's words behind the calm line", () => {
    const error = new ServerError("no such bot");
    expect(error.message).toBe("That bot isn't here anymore. It may have been deleted or moved.");
    expect(serverWords(error)).toBe("no such bot");
    expect(serverWords(new Error("stop failed"))).toBe("stop failed");
    expect(serverWords("plain")).toBe("plain");
  });
});
