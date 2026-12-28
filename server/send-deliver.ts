// `deliver: "after"` keeps a busy bot's send in the steer queue for its own turn.
import type { ProviderAdapter } from "./contracts.ts";

// Nothing else answers a send the bot takes mid-turn, so a bot told to wait looks stuck.
export const ANSWER_NOW =
  "[Wink note, automated, not from the person. The person is waiting on the message below. Answer it now in one short line about what it says, never a stock 'Got it', then continue unless they asked you to stop or pause. In your final reply say only what is new.]";

type SteerAdapter = { capabilities: { queueing?: boolean }; steer?: ProviderAdapter["steer"] };

/** The send joins the running turn: busy, a steering engine, and not sent "after this turn". */
export function steersSend<A extends SteerAdapter>(
  adapter: A | undefined,
  busy: boolean | undefined,
  after: boolean,
): adapter is A & { steer: NonNullable<A["steer"]> } {
  return busy === true && !after && adapter?.capabilities.queueing === true && adapter.steer !== undefined;
}
