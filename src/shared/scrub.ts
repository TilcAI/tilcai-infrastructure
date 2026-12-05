/**
 * Free text (errors, notes, summaries, URLs) can carry a secret that no field name gives away: a bearer token echoed by a
 * provider, a key in a query string. This removes the shapes that are secrets wherever they sit. It is a net under the
 * allowlists, not a replacement for them.
 */
const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted-jwt]"],
  [/\b(authorization|api[_-]?key|access[_-]?token|token|secret|password|passwd|signature)(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, "$1$2[redacted]"],
  [/\b(https?:\/\/)[^\s/@:"']+:[^\s/@"']*@/gi, "$1[redacted]@"],
  [/(\bhttps?:\/\/[^\s?#"']+)\?[^\s#"']*/gi, "$1?[redacted]"],
];
/** 32-byte hex is a private key or a transaction hash: only text that is never meant to carry a hash may drop it. */
const LONG_HEX = /\b(?:0x)?[0-9a-fA-F]{64,}\b/g;

export function scrubText(text: string, opts: { hex?: boolean } = {}): string {
  let out = text;
  for (const [re, to] of SECRET_SHAPES) out = out.replace(re, to);
  return opts.hex ? out.replace(LONG_HEX, "[redacted-hex]") : out;
}
