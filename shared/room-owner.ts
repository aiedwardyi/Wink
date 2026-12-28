import { z } from "zod";

const person = z.string().regex(/^[\w-]{1,64}$/);
const file = z.string().regex(/^[\w-]{24}$/);
export const roomRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("everyone") }),
  z.object({ kind: z.literal("mentions") }),
  z.object({ kind: z.literal("member"), botId: z.string().max(200) }),
]);

// Exactly one change. A room key never takes the rest of a local group patch.
export const ownerActionSchema = z.union([
  z.strictObject({ name: z.string() }),
  z.strictObject({ picture: file.nullable() }),
  z.strictObject({ bulletin: z.string() }),
  z.strictObject({ defaultResponder: roomRuleSchema }),
  z.strictObject({ letBack: person }),
  z.strictObject({ guestLinks: z.strictObject({ personId: person, on: z.boolean() }) }),
  z.strictObject({ files: z.literal(true) }),
  z.strictObject({ deleteFile: file }),
  z.strictObject({ deleteGroup: z.literal(true) }),
]);

export type OwnerAction = z.infer<typeof ownerActionSchema>;
