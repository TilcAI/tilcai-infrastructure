import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Application-level encryption of personal fields at rest (AES-256-GCM). The envelope is
 * `enc:v1:<keyId>:<iv>:<ciphertext+tag>`; the context (table.column:rowId) is authenticated, so a value moved to another
 * row or column does not open. Values without the prefix are rows written before encryption and are returned as they are.
 * The first key encrypts; the rest only decrypt (rotation). Disk or bucket encryption is a separate layer this does not claim.
 */
const PREFIX = "enc:v1:";

export interface DataKey { id: string; key: Buffer }

/** `id:base64,id:base64` → keys (first = active). Throws on a malformed entry so a bad deploy stops at startup. */
export function parseDataKeys(spec: string): DataKey[] {
  return spec.split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [id, b64, extra] = entry.split(":");
    const key = Buffer.from(b64 ?? "", "base64");
    if (!id || !/^[A-Za-z0-9_-]{1,16}$/.test(id) || extra !== undefined || key.length !== 32) throw new Error("TILCAI_DATA_KEYS entries must be <id>:<base64 of 32 bytes>");
    return { id, key };
  });
}

export class FieldCipher {
  private readonly byId: Map<string, Buffer>;
  constructor(private readonly keys: readonly DataKey[]) {
    if (keys.length === 0) throw new Error("FieldCipher needs at least one key");
    this.byId = new Map(keys.map((k) => [k.id, k.key]));
  }

  seal(value: string | null, context: string): string | null {
    if (value === null) return null;
    const active = this.keys[0]!;
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", active.key, iv);
    c.setAAD(Buffer.from(context));
    const body = Buffer.concat([c.update(value, "utf8"), c.final(), c.getAuthTag()]);
    return `${PREFIX}${active.id}:${iv.toString("base64url")}:${body.toString("base64url")}`;
  }

  open(stored: string | null, context: string): string | null {
    if (stored === null || !stored.startsWith(PREFIX)) return stored;
    const [id, iv, body] = stored.slice(PREFIX.length).split(":");
    const key = id ? this.byId.get(id) : undefined;
    if (!key || !iv || !body) throw new Error(`personal data cannot be opened: key ${id ?? "?"} is not configured`);
    const raw = Buffer.from(body, "base64url");
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString("utf8");
  }
}

/** The last 4 characters, the rest hidden: enough to recognise an account, not to use it. */
export function maskAccount(value: string | null): string | null {
  if (value === null) return null;
  const tail = value.replace(/\s/g, "").slice(-4);
  return `****${tail}`;
}
