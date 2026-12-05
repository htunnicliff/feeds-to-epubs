/**
 * A software WebAuthn authenticator for tests: ES256 keys, "none"
 * attestation, user presence + verification flags.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";

type Cbor = number | string | Uint8Array | Cbor[] | Map<Cbor, Cbor> | { [k: string]: Cbor };

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

export function cbor(v: Cbor): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") {
    const s = Buffer.from(v, "utf8");
    return Buffer.concat([head(3, s.length), s]);
  }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
  return Buffer.concat([
    head(5, entries.length),
    ...entries.flatMap(([k, val]) => [cbor(k), cbor(val)]),
  ]);
}

const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

export interface Credential {
  id: Buffer;
  privateKey: KeyObject;
  publicJwk: { x: string; y: string };
  userHandle?: string;
  counter: number;
}

export class VirtualAuthenticator {
  readonly origin: string;
  readonly rpId: string;
  credentials: Credential[] = [];

  constructor(origin: string) {
    this.origin = origin;
    this.rpId = new URL(origin).hostname;
  }

  #authData(flags: number, counter: number, attested?: Credential): Buffer {
    const parts: Buffer[] = [sha256(this.rpId), Buffer.from([flags]), Buffer.alloc(4)];
    parts[2].writeUInt32BE(counter);
    if (attested) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(attested.id.length);
      const cose = cbor(
        new Map<Cbor, Cbor>([
          [1, 2], // kty: EC2
          [3, -7], // alg: ES256
          [-1, 1], // crv: P-256
          [-2, Buffer.from(attested.publicJwk.x, "base64url")],
          [-3, Buffer.from(attested.publicJwk.y, "base64url")],
        ]),
      );
      parts.push(Buffer.alloc(16), len, attested.id, cose);
    }
    return Buffer.concat(parts);
  }

  /** Answer `navigator.credentials.create()` for the given options JSON. */
  create(
    options: { challenge: string; rp: { id?: string }; user: { id: string } },
    opts: { uv?: boolean; origin?: string } = {},
  ) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const cred: Credential = {
      id: randomBytes(16),
      privateKey,
      publicJwk: jwk,
      userHandle: options.user.id,
      counter: 0,
    };
    const clientDataJSON = JSON.stringify({
      type: "webauthn.create",
      challenge: options.challenge,
      origin: opts.origin ?? this.origin,
      crossOrigin: false,
    });
    const flags = 0x01 | (opts.uv === false ? 0 : 0x04) | 0x40; // UP | UV | AT
    const attestationObject = cbor({
      fmt: "none",
      attStmt: {},
      authData: this.#authData(flags, 0, cred),
    });
    this.credentials.push(cred);
    return {
      id: b64u(cred.id),
      rawId: b64u(cred.id),
      type: "public-key",
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  /** Answer `navigator.credentials.get()` with the given (or first) credential. */
  get(options: { challenge: string }, cred: Credential = this.credentials[0]) {
    cred.counter++;
    const clientDataJSON = JSON.stringify({
      type: "webauthn.get",
      challenge: options.challenge,
      origin: this.origin,
      crossOrigin: false,
    });
    const authData = this.#authData(0x01 | 0x04, cred.counter);
    const signature = sign(
      "sha256",
      Buffer.concat([authData, sha256(clientDataJSON)]),
      cred.privateKey,
    );
    return {
      id: b64u(cred.id),
      rawId: b64u(cred.id),
      type: "public-key",
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        userHandle: cred.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}

/** Minimal cookie jar over Set-Cookie headers. */
export class CookieJar {
  #cookies = new Map<string, string>();

  store(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0/i.test(a)) || value === "";
      if (expired) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  /** Seed the jar from a Cookie header value (`a=1; b=2`). */
  with(cookieHeader: string): this {
    for (const pair of cookieHeader.split(";")) {
      const eq = pair.indexOf("=");
      if (eq > 0) this.#cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return this;
  }

  has(name: string): boolean {
    return this.#cookies.has(name);
  }
}
