export const deviceCodes = { pairing: "wkp_", phone: "wkd_", tailnet: "wkt_", invite: "wki_", member: "wkg_", visitor: "wgk_" };
export const relayCodes = { pc: "wkt1", account: "wka1", invite: "wki1" };
export const setupCode = "wks1";
export const remoteLink = "remote?key=";

export const pairingDigits = 6;
export const roomAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const roomLengths = [6, 8];
const roomPattern = roomLengths.map(length => `[${roomAlphabet}]{${length}}`).join("|");
export const roomCode = new RegExp(`^(?:${roomPattern})$`);
const digits = `[0-9]{${pairingDigits}}`;
const label = String.raw`(?:[Cc][Oo][Dd][Ee]|코드)["']?\s*[:=]?\s*["']?`;
export const codeTail = new RegExp(`(?:[Cc](?:[Oo][Dd]?)?|코|${label}[A-Z0-9]{0,${roomLengths[1]}})$`);
const candidate = `(?:${digits}|${roomPattern})`;
const mixed = `(?=[${roomAlphabet}]*[2-9])(?=[${roomAlphabet}]*[A-Z])(?:${roomPattern})`;
const shortCode = new RegExp(String.raw`^(?:${candidate})$|(?<![\p{L}\p{N}_#])(?:(?<=${label})${candidate}|${mixed})(?![\p{L}\p{N}_])`, "gu");

const format = ([prefix, chars, count]) => new RegExp(`\\b${prefix.replace(/[.?]/g, "\\$&")}${chars.source}${count}`, "g");
const devices = Object.values(deviceCodes).map(tag => [tag, /[A-Za-z0-9_-]/, "{43,}"]);
const tickets = Object.values(relayCodes).map(tag => [tag + ".", /[A-Za-z0-9_.-]/, "+"]);
// Live messages keep their existing masks. Recorded copies cover every issuer.
const messages = devices.filter(([prefix]) => prefix !== deviceCodes.tailnet);
export const messageFormats = messages.map(format);
export const messageCodes = messages.map(([prefix, chars]) => [prefix, chars]);
export const ticketFormats = tickets.map(format);
// Match a whole setup code before the invite inside it.
const all = [
  [setupCode + ":", /[A-Za-z0-9_.:-]/, "+"],
  ...tickets,
  ...devices,
  [remoteLink, /[A-Fa-f0-9]/, "{64}"],
];
export const winkFormats = [...all.map(format), shortCode];
export const winkStarters = all.map(([prefix, chars]) => [prefix, chars]);
export const winkHint = new RegExp(winkStarters.map(([prefix]) => prefix.replace(/[.?]/g, "\\$&")).concat("[0-9A-Z]{6}").join("|"));
