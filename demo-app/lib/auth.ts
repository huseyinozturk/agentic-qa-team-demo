import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export interface PasswordDigest {
  salt: string;
  hash: string;
}

/** Hash a password with scrypt and a per-user random salt. */
export function hashPassword(password: string, salt?: string): PasswordDigest {
  const actualSalt = salt ?? randomBytes(16).toString("hex");
  const hash = scryptSync(password, actualSalt, 64).toString("hex");
  return { salt: actualSalt, hash };
}

/** Verify a password against a stored scrypt salt and hash using a constant-time comparison. */
export function verifyPassword(password: string, salt: string, expectedHashHex: string): boolean {
  try {
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHashHex, "hex");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

/** Create an HMAC-SHA256 signed, URL-safe session token. */
export function signSessionToken(
  userId: string,
  secret: string,
  now: Date,
  ttlSeconds: number,
): string {
  const issuedAt = Math.floor(now.getTime() / 1000);
  const payload: SessionPayload = {
    sub: userId,
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
    jti: randomBytes(8).toString("hex"),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

/** Verify token signature and expiry. Returns the decoded payload or null. */
export function verifySessionToken(
  token: string,
  secret: string,
  now: Date,
): SessionPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;

  const expected = createHmac("sha256", secret).update(encoded).digest("base64url");
  const actualBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<SessionPayload>;
    if (
      typeof payload.sub !== "string" ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    if (payload.exp <= Math.floor(now.getTime() / 1000)) return null;
    return {
      sub: payload.sub,
      iat: payload.iat,
      exp: payload.exp,
      jti: typeof payload.jti === "string" ? payload.jti : "",
    };
  } catch {
    return null;
  }
}
