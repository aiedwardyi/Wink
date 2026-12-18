// /api/room-models/: which engine and model this PC's own bots run, for the groups it hosts.
// The host's window sends them, as the People list shows them; the group state carries them to every PC.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { roomModel, type RoomModel } from "../../shared/room-model.ts";
import { roomsDatabase } from "./db.ts";

export interface ModelDeps {
  /** A model changed: every hosted room's state goes out again. */
  hostChanged(): void;
}

const ready = new WeakSet<DatabaseSync>();

function db(): DatabaseSync {
  const database = roomsDatabase();
  if (!ready.has(database)) {
    database.exec("CREATE TABLE IF NOT EXISTS host_bot_models (bot_id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL)");
    ready.add(database);
  }
  return database;
}

export function hostBotModel(botId: string): RoomModel | undefined {
  const row = db().prepare("SELECT kind, label FROM host_bot_models WHERE bot_id = ?").get(botId) as { kind: string; label: string } | undefined;
  return roomModel(row);
}

/** Every bot the window lists; a bot left out, or with a model that fails the check, has none. */
const hostModelsSchema = z.object({ models: z.record(z.string().max(64), z.unknown()) });

function setHostBotModels(sent: Record<string, unknown>): boolean {
  const next = new Map(Object.entries(sent).flatMap(([id, value]) => {
    const model = roomModel(value);
    return model ? [[id, model] as const] : [];
  }));
  const rows = db().prepare("SELECT bot_id, kind, label FROM host_bot_models").all() as Array<{ bot_id: string; kind: string; label: string }>;
  if (rows.length === next.size && rows.every((row) => next.get(row.bot_id)?.kind === row.kind && next.get(row.bot_id)?.label === row.label)) return false;
  db().exec("BEGIN");
  try {
    db().exec("DELETE FROM host_bot_models");
    const insert = db().prepare("INSERT INTO host_bot_models (bot_id, kind, label) VALUES (?, ?, ?)");
    for (const [id, model] of next) insert.run(id, model.kind, model.label);
    db().exec("COMMIT");
  } catch (error) {
    db().exec("ROLLBACK");
    throw error;
  }
  return true;
}

export async function roomModelRoute(method: string, path: string, body: () => Promise<unknown>, deps: ModelDeps): Promise<{ status: number; body: unknown } | null> {
  if (path !== "/api/room-models/host") return null;
  if (method !== "POST") return { status: 404, body: { error: "not found" } };
  const sent = hostModelsSchema.safeParse(await body());
  if (!sent.success || Object.keys(sent.data.models).length > 500) return { status: 400, body: { error: "bad models" } };
  if (setHostBotModels(sent.data.models)) deps.hostChanged();
  return { status: 200, body: { ok: true } };
}
