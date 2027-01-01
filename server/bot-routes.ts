import { unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { BOT_AVATAR_PICKER_ORDER, botAvatarChoiceSchema, botAvatarUrlFromStoredPath } from "../shared/bot-avatar.ts";
import type { RefusedReply } from "../shared/chat-error.ts";
import { sameModelSelection } from "../shared/model-selection.ts";
import { ABOUT_YOU_MAX_PASTE, addToBotMemory, day, readImportRequest } from "./about-you.ts";
import { saveImage } from "./attachments.ts";
import { avatarGenerationRequestSchema, avatarGenerationStateMatches, generateAvatarImage, snapshotAvatarGenerationState } from "./avatar-image.ts";
import { validateBotCwd } from "./bot-cwd.ts";
import type { BotAccounts } from "./bot-accounts.ts";
import { botHooksSchema, pictureStampsError } from "./bot-hooks.ts";
import { parseBotProfilePatch, type BotProfilePatchInput } from "./bot-profile.ts";
import { cloudBackendChangeError } from "./cloud-backend.ts";
import type { AppConfig } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { warmPool } from "./drivers/warm-pool.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { json, readBody } from "./http-helpers.ts";
import type { KeepGoing } from "./keep-going.ts";
import { applyEffortPick } from "./live-effort.ts";
import type { createMemoryHealthCheck } from "./memory-health.ts";
import { modelPickPatch } from "./pending-model.ts";
import { parseTimeline, PICKS_FILE, timelineEntries } from "./picks.ts";
import { validateProjectNotes, type createProjectNotesCheck } from "./project-notes.ts";
import { requestError } from "./request-error.ts";
import { sectionKey, type BotRecord, type Store } from "./store.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { readTimelinePicks } from "./timeline-picks.ts";
import { botTries, chatProject } from "./tries.ts";
import { isMemoryTopicName, listMemoryTopics, MEMORY_FILE_MAX_BYTES, readMemoryFile, readMemoryTopic, saveMemoryFile, workspaceDir } from "./workspace.ts";

type BotRouteDeps = {
  preparing?: (botId: string) => boolean;
  prepareRefusalSwitch?: (bot: BotRecord, selection: ModelSelection, reply: RefusedReply) => ((updated: BotRecord) => void) | undefined;
  cancelUsageWait?: (botId: string) => void;
  cfg: AppConfig;
  registry: ProviderRegistry;
  accountBots?: BotAccounts;
  defaultSelection: (current?: ModelSelection) => Promise<ModelSelection>;
  botJobSchema: z.ZodString;
  checkedModelSelection: (raw: unknown, existing?: boolean, requireAvailableModel?: boolean) => { ok: true; selection: ModelSelection } | { ok: false; status: number; error: string };
  restoreWait?: (of?: string) => Promise<unknown> | undefined;
  store: Store;
  keepGoing: KeepGoing;
  wireBot: (bot: BotRecord) => Record<string, unknown>;
  storedAvatarExists: (avatarUrl: string) => boolean;
  broadcast: (payload: Record<string, unknown>) => void;
  taskPacketForWrite: (threadId: string) => TaskResumePacket | null;
  projectNotesCheck: ReturnType<typeof createProjectNotesCheck>;
  memoryHealthCheck: ReturnType<typeof createMemoryHealthCheck>;
  noteTalked: (botId: string) => void;
  /** Rebuilds the bot's memory lookup index (memory-lookup.ts refresh). */
  refreshLookup: (botId: string) => Promise<void>;
  activeVpsThreads: Map<string, string>;
  resumePaneWakes: (botId: string) => void;
};

export function createBotRoutes(deps: BotRouteDeps) {
  const {
    cfg,
    registry,
    defaultSelection,
    botJobSchema,
    checkedModelSelection,
    store,
    keepGoing,
    wireBot,
    storedAvatarExists,
    broadcast,
    taskPacketForWrite,
    projectNotesCheck,
    memoryHealthCheck,
    activeVpsThreads,
    resumePaneWakes,
  } = deps;
  const patchTurns = new Map<string, Promise<unknown>>();
  const waitForSelection = (selection: unknown) => {
    const target = (selection as { instanceId?: unknown } | null)?.instanceId;
    const account = typeof target === "string" && deps.accountBots?.routedAccount(target.trim());
    if (account) return registry.waitForLogin(account);
  };
  const applyProfile =(id: string, input: BotProfilePatchInput) => {
    const parsed = parseBotProfilePatch(input, true);
    if (!parsed.ok) return { status: 400, error: parsed.error };
    if (parsed.patch.avatarUrl && !storedAvatarExists(parsed.patch.avatarUrl)) {
      return { status: 400, error: "avatarUrl must reference an existing stored image" };
    }
    const bot = store.patchBot(id, parsed.patch);
    if (!bot) return { status: 404, error: "no such bot" };
    const visible = wireBot(bot);
    broadcast({ kind: "bot", bot: visible });
    return { status: 200, bot: visible };
  };
  return {
    applyProfile,
    order: async (req: IncomingMessage, res: ServerResponse) => {
      const parsed = z.object({ botIds: z.array(z.string()) }).safeParse(await readBody(req));
      if (!parsed.success || !store.reorderBots(parsed.data.botIds)) {
        return json(res, 400, { error: "botIds must list every bot exactly once" });
      }
      return json(res, 200, { botIds: parsed.data.botIds });
    },
    create: async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "bot must be a JSON object" });
      }
      if (body.requireAvailableModel !== undefined && typeof body.requireAvailableModel !== "boolean") {
        return json(res, 400, { error: "requireAvailableModel must be true or false" });
      }
      if (body.requireAvailableModel === true && body.modelSelection === undefined) {
        return json(res, 400, { error: "requireAvailableModel requires modelSelection" });
      }
      let job: string | undefined;
      if (body.job !== undefined) {
        const parsedJob = botJobSchema.safeParse(body.job);
        if (!parsedJob.success) {
          return json(res, 400, { error: "job must not be empty" });
        }
        job = parsedJob.data;
      }
      const profileInput = Object.fromEntries(
        ["name", "title", "description"]
          .filter((key) => body[key] !== undefined)
          .map((key) => [key, body[key]]),
      );
      // a job with no description becomes the bot's Instructions, so it meets the same limit
      const profile = parseBotProfilePatch(job === undefined || "description" in profileInput ? profileInput : { ...profileInput, description: job }, true);
      if (!profile.ok) return json(res, 400, { error: profile.error });
      let section: string | undefined;
      if (body.section !== undefined && body.section !== null) {
        if (typeof body.section !== "string") return json(res, 400, { error: "section must be a string" });
        section = body.section.trim() || undefined;
        if (section && section.length > 60) {
          return json(res, 400, { error: "section must be at most 60 characters" });
        }
      }
      let selection: ModelSelection;
      if (body.modelSelection === undefined) {
        selection = await defaultSelection();
      } else {
        await waitForSelection(body.modelSelection);
        const checked = checkedModelSelection(body.modelSelection, false, body.requireAvailableModel === true);
        if (!checked.ok) return json(res, checked.status, { error: checked.error });
        selection = checked.selection.mode === "automatic" ? await defaultSelection(checked.selection) : checked.selection;
      }
      const palette = [
        "green",
        "blue",
        "red",
        "orange",
        "purple",
        "cyan",
        "pink",
        "yellow",
        "teal",
        "coral",
        "white",
        "black",
        "gray",
      ] as const satisfies readonly BotRecord["color"][];
      const color = palette.find((name) => name === body.color);
      let mascotStyle: z.infer<typeof botAvatarChoiceSchema> | undefined;
      if (body.mascotStyle !== undefined) {
        const parsedStyle = botAvatarChoiceSchema.safeParse(body.mascotStyle);
        if (!parsedStyle.success) {
          return json(res, 400, {
            error: `mascotStyle must be one of ${BOT_AVATAR_PICKER_ORDER.join(", ")}`,
          });
        }
        mascotStyle = parsedStyle.data;
      }
      let cwd: string | undefined;
      if (body.cwd !== undefined) {
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return json(res, 400, { error: checked.error, code: checked.code });
        cwd = checked.cwd ?? undefined;
      }
      // no computer is set at create, so the local Auto acknowledgement cannot apply
      const createProfile: Parameters<typeof store.createBot>[0] = { ...profile.patch, section, modelSelection: selection, color, mascotStyle, autoApprove: true };
      if (cwd) createProfile.cwd = cwd;
      const bot = store.createBot(createProfile, { job });
      return json(res, 201, {
        bot: {
          ...wireBot(bot),
          messages: [],
          activeLeafId: store.activeLeaf(bot.threadId),
        },
      });
    },
    generateAvatar: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const existing = store.bot(m[1]);
      if (!existing) return json(res, 404, { error: "no such bot" });
      // Generation is slow and both desktop and companion clients may edit or
      // delete this bot while it is in flight. Snapshot the two fields this
      // request owns before the first await so a late result cannot win.
      const initialAvatar = snapshotAvatarGenerationState(existing);
      const parsed = avatarGenerationRequestSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: `prompt must be at most 400 characters` });
      }
      const generated = await generateAvatarImage(cfg.imageGen?.key ?? "", existing, parsed.data.prompt);
      const current = store.bot(existing.id);
      if (!current) return json(res, 404, { error: "no such bot" });
      if (!avatarGenerationStateMatches(initialAvatar, current)) {
        return json(res, 409, { error: "avatar changed while generation was in progress" });
      }
      const saved = saveImage(generated.bytes, generated.mime);
      const avatarUrl = botAvatarUrlFromStoredPath(saved.path);
      if (!avatarUrl) throw Object.assign(new Error("Could not store the generated avatar"), { status: 500 });
      const avatarCrop = initialAvatar.avatarCrop && initialAvatar.avatarCrop !== "mascot"
        ? initialAvatar.avatarCrop
        : "circle";
      const bot = store.patchBot(current.id, { avatarUrl, avatarCrop });
      if (!bot) {
        // There are no awaits between the refreshed lookup and this patch, but
        // keep the attachment invariant explicit if the store ever changes.
        try { unlinkSync(saved.path); } catch {}
        return json(res, 404, { error: "no such bot" });
      }
      const visible = wireBot(bot);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 201, { avatarUrl, bot: visible });
    },
    patchProfile: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const result = applyProfile(m[1], await readBody(req));
      return json(res, result.status, result.bot ? { bot: result.bot } : { error: result.error });
    },
    read: async (res: ServerResponse, m: RegExpMatchArray) => {
      const bot = store.patchBot(m[1], { unread: false });
      if (!bot) return json(res, 404, { error: "no such bot" });
      const visible = wireBot(bot);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    },
    setKeepGoing: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      if (typeof body.on !== "boolean") return json(res, 400, { error: "on must be true or false" });
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // Approval stays with this thread's task as its plan changes.
      if (body.on) {
        resumePaneWakes(bot.id);
        keepGoing.enable(bot.id, bot.threadId, taskPacketForWrite(bot.threadId));
      } else {
        try { keepGoing.disable(bot.id, true); }
        catch (error) {
          broadcast({ kind: "bot", bot: wireBot(bot) });
          const failure = requestError(error);
          return json(res, failure.status, failure.body);
        }
      }
      const visible = wireBot(bot);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    },
    alwaysAllow: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      const allowKey = typeof body.allowKey === "string" ? body.allowKey : "";
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      if (!allowKey) return json(res, 400, { error: "allowKey required" });
      const pending = store.optionRows(bot.threadId).some((message) =>
        message.card?.requestId &&
        !message.card.answered &&
        message.card.dismissed !== true &&
        message.card.allowKey === allowKey
      );
      if (!pending) {
        return json(res, 409, { error: "that grant is not on a pending approval for this bot" });
      }
      const updated = store.patchBot(bot.id, {
        alwaysAllow: [...new Set([...(bot.alwaysAllow ?? []), allowKey])].slice(0, 200),
      })!;
      const visible = wireBot(updated);
      broadcast({ kind: "bot", bot: visible });
      return json(res, 200, { bot: visible });
    },
    patch: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      // A plain model switch waits only for its engine's account; any other edit keeps the whole startup wait.
      // Edits to one bot still land in arrival order, so an earlier pick held for its account never overwrites a later one.
      const target = (body.modelSelection as { instanceId?: unknown } | null | undefined)?.instanceId;
      const switchOnly = Object.keys(body).every((key) => ["modelSelection", "holdForSwitch", "requireAvailableModel", "continueRefusal"].includes(key));
      const refusal = z.object({ threadId: z.string(), messageId: z.string() }).optional().safeParse(body.continueRefusal);
      if (!refusal.success || (refusal.data && (!switchOnly || body.holdForSwitch))) return json(res, 400, { error: "invalid model switch" });
      const turn = (patchTurns.get(m[1]) ?? Promise.resolve())
        .then(() => deps.restoreWait?.(switchOnly && typeof target === "string" ? target.trim() : undefined))
        .then(() => waitForSelection(body.modelSelection));
      patchTurns.set(m[1], turn);
      await turn;
      if (patchTurns.get(m[1]) === turn) patchTurns.delete(m[1]);
      const existingBot = store.bot(m[1]);
      if (body.requireAvailableModel !== undefined && typeof body.requireAvailableModel !== "boolean") {
        return json(res, 400, { error: "requireAvailableModel must be true or false" });
      }
      // Neither Codex (free-form string field) nor Grok (lazy, logs-only)
      // rejects an unknown effort level at their own boundary - this is the
      // only real gate, so it stays. But it fires only when the target
      // instance actually resolves. An instance that isn't there declares no
      // levels, and rejecting against that empty list would 400 the *whole*
      // request: this is the app's general-purpose bot endpoint, and
      // duplicateBot re-sends the source bot's entire modelSelection beside
      // its name, title and description, so a source engine that happens to
      // be offline would cost the copy all of them. Letting it through is
      // safe - startTurn refuses to run a turn on an unavailable instance
      // anyway, so an unverifiable level never reaches a CLI.
      const rawSelection = (body as Record<string, unknown>).modelSelection;
      if (body.requireAvailableModel === true && rawSelection === undefined) {
        return json(res, 400, { error: "requireAvailableModel requires modelSelection" });
      }
      let normalizedSelection: ModelSelection | undefined;
      if (rawSelection !== undefined) {
        const checked = checkedModelSelection(rawSelection, Boolean(existingBot), body.requireAvailableModel === true || Boolean(refusal.data));
        if (!checked.ok) return json(res, checked.status, { error: checked.error });
        normalizedSelection = checked.selection;
      }
      // Persona/profile fields reach prompts and paired clients. Both this
      // broad desktop endpoint and the paired-safe profile endpoint pass
      // through the same validation and clear-value normalization.
      const profile = parseBotProfilePatch(body);
      if (!profile.ok) return json(res, 400, { error: profile.error });
      if (profile.patch.avatarUrl && !storedAvatarExists(profile.patch.avatarUrl)) {
        return json(res, 400, { error: "avatarUrl must reference an existing stored image" });
      }
      const patch: Record<string, unknown> = {};
      Object.assign(patch, profile.patch);
      let section: string | undefined | null;
      if (body.section !== undefined) {
        if (body.section === null) section = null;
        else if (typeof body.section !== "string") return json(res, 400, { error: "section must be a string" });
        else {
          const trimmed = body.section.trim();
          if (!trimmed) section = null;
          else if (trimmed.length > 60) return json(res, 400, { error: "section must be at most 60 characters" });
          else section = trimmed;
        }
      }
      for (const key of ["unread", "computer", "cloudBackend", "color", "mascotExpression", "pinned", "hidden"] as const) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      if (body.mascotStyle !== undefined) {
        if (body.mascotStyle === null || body.mascotStyle === "") {
          patch.mascotStyle = undefined;
        } else {
          const parsedStyle = botAvatarChoiceSchema.safeParse(body.mascotStyle);
          if (!parsedStyle.success) {
            return json(res, 400, {
              error: `mascotStyle must be one of ${BOT_AVATAR_PICKER_ORDER.join(", ")}`,
            });
          }
          patch.mascotStyle = parsedStyle.data;
        }
      }
      // one pinned message per thread; null/"" clears. The id is not
      // validated against the transcript here - a pin whose message was
      // edited to another branch or deleted simply resolves to nothing.
      if (body.pinnedMessageId !== undefined) {
        if (body.pinnedMessageId === null || body.pinnedMessageId === "") patch.pinnedMessageId = undefined;
        else if (typeof body.pinnedMessageId === "string" && /^[\w-]+$/.test(body.pinnedMessageId)) {
          patch.pinnedMessageId = body.pinnedMessageId;
        } else return json(res, 400, { error: "pinnedMessageId must be a message id" });
      }
      if (section !== undefined) patch.section = section ?? undefined;
      if (body.chiefOfStaff === false) patch.chiefOfStaff = false;
      // per-bot gate on the workspace's connected apps (Composio)
      if (body.composio !== undefined) {
        if (typeof body.composio !== "boolean") return json(res, 400, { error: "composio must be true or false" });
        patch.composio = body.composio;
      }
      if (body.shareTerminalWithChat !== undefined) {
        if (typeof body.shareTerminalWithChat !== "boolean") return json(res, 400, { error: "shareTerminalWithChat must be true or false" });
        patch.shareTerminalWithChat = body.shareTerminalWithChat;
      }
      if (body.readAt !== undefined) {
        if (!Number.isFinite(body.readAt)) return json(res, 400, { error: "readAt must be a time in ms" });
        patch.readAt = body.readAt;
        if (body.unread === true && typeof body.unreadFromId === "string") patch.unreadFromId = body.unreadFromId;
      }
      if (body.unread === true && typeof body.unreadAfterId === "string") patch.unreadAfterId = body.unreadAfterId;
      if (body.leanStartup !== undefined) {
        if (typeof body.leanStartup !== "boolean") return json(res, 400, { error: "leanStartup must be true or false" });
        patch.leanStartup = body.leanStartup;
      }
      if (body.hooks !== undefined) {
        const hooks = botHooksSchema.nullable().safeParse(body.hooks);
        if (!hooks.success) return json(res, 400, { error: hooks.error.issues[0]?.message ?? "invalid hooks" });
        patch.hooks = hooks.data ?? undefined;
      }
      if (body.memoryNotes !== undefined) {
        if (typeof body.memoryNotes !== "boolean") return json(res, 400, { error: "memoryNotes must be true or false" });
        patch.memoryNotes = body.memoryNotes;
      }
      if (body.projectNotes !== undefined) {
        const notes = validateProjectNotes(body.projectNotes);
        if (!notes.ok) return json(res, 400, { error: notes.error });
        patch.projectNotes = notes.path ?? undefined;
      }
      if (
        body.computer !== undefined &&
        !["cloud", "vm", "local", "off"].includes(String(body.computer))
      ) {
        return json(res, 400, { error: "computer must be cloud, vm, local, or off" });
      }
      if (body.cloudBackend !== undefined && !["box", "vps"].includes(String(body.cloudBackend))) {
        return json(res, 400, { error: "cloudBackend must be box or vps" });
      }
      if (body.autoStartVps !== undefined) {
        if (typeof body.autoStartVps !== "boolean") return json(res, 400, { error: "autoStartVps must be true or false" });
        patch.autoStartVps = body.autoStartVps;
      }
      if (body.chiefOfStaff !== undefined && typeof body.chiefOfStaff !== "boolean") {
        return json(res, 400, { error: "chiefOfStaff must be true or false" });
      }
      if (body.cloudBackend !== undefined) {
        const backendError = cloudBackendChangeError(Boolean(existingBot?.busy), activeVpsThreads.has(m[1]));
        if (backendError) return json(res, 409, { error: backendError });
      }
      // Capture before patchBot: it mutates the record in place, so
      // existingBot.cwd would already read the new value afterwards.
      let cwdBefore: string | undefined;
      if (body.cwd !== undefined) {
        const checked = validateBotCwd(body.cwd);
        if (!checked.ok) return json(res, 400, { error: checked.error, code: checked.code });
        cwdBefore = existingBot?.cwd ?? undefined;
        patch.cwd = checked.cwd ?? undefined;
      }
      const pictures = (patch.hooks as BotRecord["hooks"])?.pictures;
      if (existingBot && pictures) {
        const cwd = body.cwd !== undefined ? patch.cwd as string | undefined : existingBot.cwd;
        const roots = [cwd, workspaceDir(existingBot.id)].filter((root): root is string => Boolean(root));
        const error = pictureStampsError(pictures.stamps, roots);
        if (error) return json(res, 400, { error });
      }
      if (body.hidden === true && existingBot?.chiefOfStaff && body.chiefOfStaff !== false) {
        return json(res, 400, { error: "choose another Chief of Staff before hiding this bot" });
      }
      // the permission fields decide what runs unattended, so they are
      // type-checked rather than copied through: a string alwaysAllow would
      // still answer .includes() - with substring matches, not tool names
      if (body.autoApprove !== undefined) {
        if (typeof body.autoApprove !== "boolean") return json(res, 400, { error: "autoApprove must be true or false" });
        patch.autoApprove = body.autoApprove;
      }
      if (body.autoReview !== undefined) {
        if (body.autoReview !== "off" && body.autoReview !== "shadow" && body.autoReview !== "enforce") {
          return json(res, 400, { error: "autoReview must be off, shadow, or enforce" });
        }
        patch.autoReview = body.autoReview;
      }
      // Requires acknowledgeLocalAuto so the desktop dialog can't be skipped
      // by accident. It proves a human saw the warning only when the caller
      // is that dialog - the server can't tell it apart from any other
      // holder of the API token, including a bot's own agent process, so
      // this is not a boundary against a hostile agent.
      const wantsComputer = body.computer !== undefined ? body.computer : existingBot?.computer;
      const wantsAuto = body.autoApprove !== undefined ? body.autoApprove : existingBot?.autoApprove === true;
      const alreadyGranted = existingBot?.computer === "local" && existingBot?.autoApprove === true;
      if (wantsComputer === "local" && wantsAuto === true && !alreadyGranted && body.acknowledgeLocalAuto !== true) {
        return json(res, 400, {
          error: "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)",
        });
      }
      if (body.approvePeerComms !== undefined) {
        if (typeof body.approvePeerComms !== "boolean") {
          return json(res, 400, { error: "approvePeerComms must be true or false" });
        }
        patch.approvePeerComms = body.approvePeerComms;
      }
      if (body.alwaysAllow !== undefined) {
        if (!Array.isArray(body.alwaysAllow) || body.alwaysAllow.some((t: unknown) => typeof t !== "string")) {
          return json(res, 400, { error: "alwaysAllow must be a list of tool keys" });
        }
        patch.alwaysAllow = [...new Set(body.alwaysAllow as string[])].slice(0, 200);
      }
      if (existingBot?.computer === "local" && body.computer !== undefined && body.computer !== "local") {
        const instance = deps.accountBots ? deps.accountBots.instance(existingBot) : registry.get(existingBot.modelSelection.instanceId);
        await instance?.adapter.interruptTurn(existingBot.threadId).catch(() => {});
      }
      const chiefMovedSections =
        Boolean(existingBot?.chiefOfStaff) &&
        body.chiefOfStaff !== false &&
        section !== undefined &&
        sectionKey(existingBot?.section) !== sectionKey(section);
      // After the awaits above, so the pick sees the bot's busy state now.
      const resume = refusal.data && existingBot && normalizedSelection && deps.prepareRefusalSwitch?.(existingBot, normalizedSelection, refusal.data);
      if (refusal.data && !resume) return json(res, 409, { error: "the switch was cancelled" });
      if (normalizedSelection && existingBot) {
        if (!sameModelSelection(existingBot.pendingModelSelection ?? existingBot.modelSelection, normalizedSelection)) deps.cancelUsageWait?.(existingBot.id);
        Object.assign(patch, modelPickPatch(existingBot, normalizedSelection, existingBot.busy || deps.preparing?.(existingBot.id)));
        // Switching back clears the pending pick. Keep the fresh selection
        // object so beginStop can distinguish this Switch from an earlier Stop.
        if (body.holdForSwitch === true && existingBot.pendingModelSelection && !patch.pendingModelSelection) {
          patch.modelSelection = normalizedSelection;
        }
      }
      const instanceOf = (record: BotRecord) => deps.accountBots ? deps.accountBots.instance(record) : registry.get(record.modelSelection.instanceId);
      const engineBefore = normalizedSelection && existingBot && instanceOf(existingBot)?.instanceId;
      // a pick held for the running turn moves the bot all the same once it ends; instance() would name the running turn's engine
      const engineAfter = (record: BotRecord) => {
        const selection = record.pendingModelSelection ?? record.modelSelection;
        try { return deps.accountBots ? deps.accountBots.resolve({ modelSelection: selection }).instanceId : selection.instanceId; } catch { return undefined; }
      };
      const bot = store.patchBot(m[1], patch);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // a warm child serves only the engine it started for; the new engine's Stop and Delete never reach it
      if (engineBefore && engineBefore !== engineAfter(bot)) warmPool.retire({ instanceId: engineBefore, threadId: bot.threadId }, "engine switched");
      // A changed working folder must reach existing tasks: their pinned
      // cwd predates the change and their resume cursors point at
      // old-rooted CLI sessions. Reset both so the next turn re-pins the
      // new folder on a fresh session. Same value = no-op.
      if (body.cwd !== undefined && cwdBefore !== (bot.cwd ?? undefined)) {
        store.resetTasksForCwdChange(bot.id);
      }
      if (body.projectNotes !== undefined) void projectNotesCheck.refresh(bot.id);
      const chiefChanges =
        body.chiefOfStaff === true || chiefMovedSections
          ? store.setChiefOfStaff(bot.id)
          : [];
      if (chiefChanges === null) return json(res, 404, { error: "no such bot" });
      if (resume) resume(bot);
      else if (normalizedSelection && body.holdForSwitch !== true) {
        await applyEffortPick(store, registry, bot.id, normalizedSelection, deps.accountBots?.instance(bot)?.instanceId);
      }
      return json(res, 200, { bot: wireBot(store.bot(bot.id) ?? bot) });
    },
    getMemory: async (res: ServerResponse, m: RegExpMatchArray) => {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      return json(res, 200, { ...readMemoryFile(m[1]), topics: listMemoryTopics(m[1]) });
    },
    putMemory: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      // Auto Notes can carry the file past the cap: it may still be edited, not grown
      const size = Buffer.byteLength(readMemoryFile(m[1]).text, "utf8");
      const parsed = z.object({ text: z.string(), baseRevision: z.string().optional() }).safeParse(await readBody(req, Math.max(1_000_000, 2 * size)));
      if (!parsed.success) return json(res, 400, { error: "text must be a string" });
      if (Buffer.byteLength(parsed.data.text, "utf8") > Math.max(MEMORY_FILE_MAX_BYTES, size)) {
        return json(res, 400, {
          error: `memory is capped at ${MEMORY_FILE_MAX_BYTES / 1024}KB - move longer notes into memory/<topic>.md files`,
        });
      }
      const saved = saveMemoryFile(m[1], parsed.data.text, parsed.data.baseRevision);
      if (saved.conflict) return json(res, 409, { error: "conflict", text: saved.text, revision: saved.revision });
      deps.noteTalked(m[1]);
      memoryHealthCheck.refresh(m[1]);
      void deps.refreshLookup(m[1]);
      // truncated echoes back so the editor can warn about the load budget
      return json(res, 200, { ok: true, truncated: saved.truncated, revision: saved.revision });
    },
    importMemory: async (req: IncomingMessage, res: ServerResponse, m: RegExpMatchArray) => {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const asked = await readImportRequest(req);
      if (!asked) return json(res, 400, { error: "text must be a string" });
      const result = addToBotMemory(m[1], asked, day(Date.now()));
      if ("error" in result) {
        if (result.error === "too-large") return json(res, 413, { error: result.error, maxBytes: ABOUT_YOU_MAX_PASTE });
        return json(res, result.error === "empty" ? 400 : 500, { error: result.error });
      }
      if (result.added) {
        deps.noteTalked(m[1]);
        memoryHealthCheck.refresh(m[1]);
        // lines past the prompt's cut are found from the next turn on, so the index is current before the reply
        await deps.refreshLookup(m[1]);
      }
      return json(res, 200, result);
    },
    memoryTopic: async (res: ServerResponse, m: RegExpMatchArray, newest = false) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // Decode before validating: a UI-sent name arrives percent-encoded
      // ("my notes.md" → "my%20notes.md"), and an encoded traversal
      // ("..%2F..") must be judged by what it decodes TO, not slip through
      // as an opaque token. Nested topics use encoded slashes.
      let name: string;
      try {
        name = decodeURIComponent(m[2]);
      } catch {
        return json(res, 400, { error: "invalid topic name" });
      }
      if (!isMemoryTopicName(name)) return json(res, 400, { error: "invalid topic name" });
      let text: string | null;
      try {
        text = readMemoryTopic(m[1], name);
      } catch {
        return json(res, 500, { error: "internal error" });
      }
      if (text === null && name === PICKS_FILE) return json(res, 200, { name, text: "", entries: [] });
      if (text === null) return json(res, 404, { error: "no such topic file" });
      if (name !== PICKS_FILE) return json(res, 200, { name, text });
      return json(res, 200, { name, ...!newest && { text }, ...await readTimelinePicks(timelineEntries(parseTimeline(text).entries), bot, store, newest) });
    },
    /** The Timeline's Tries lane: the bot's kept tries, and the project the open chat's tries are saved under. Reads only. */
    tries: async (res: ServerResponse, m: RegExpMatchArray, chat: string | null) => {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const project = chatProject(bot, chat ? store.taskByThread(bot.id, chat) : undefined);
      return json(res, 200, { project, problems: await botTries(bot.id) });
    },
  };
}
