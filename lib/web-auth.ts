import { createHash, timingSafeEqual } from "node:crypto";
import {
  clearWebAuthFailures,
  getWebAuthThrottleStatus,
  recordWebAuthFailure,
  resolveWebAuthPolicy,
  verifyWebPassword,
  type WebAuthStoreOptions,
} from "../bin/web-auth-store.js";

export { getWebAuthThrottleStatus } from "../bin/web-auth-store.js";

export const OMP_WEB_AUTH_USERNAME = "omp";

/**
 * Outcome of checking one request's credentials.
 *
 * `unavailable` is not a failed login: it means the lock is on but its
 * credential cannot be read, so the request is refused rather than waved
 * through. See `resolveWebAuthPolicy` in `bin/web-auth-store.js`.
 *
 * `throttled` means too many distinct failed passwords were tried recently;
 * even a correct credential is refused until the lockout expires.
 */
export type WebAuthDecision = "allow" | "unauthorized" | "unavailable" | "throttled";

function hashSecret(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function secretsEqual(actual: string, expected: string): boolean {
  return timingSafeEqual(hashSecret(actual), hashSecret(expected));
}

export function isWebPasswordEnabled(
  password: string | undefined = process.env.OMP_WEB_PASSWORD,
): password is string {
  return typeof password === "string" && password.length > 0;
}

/** Decode a `Basic` header, rejecting anything that is not exactly one canonical encoding. */
export function parseBasicCredentials(
  authorization: string | null,
): { username: string; password: string } | null {
  if (!authorization) return null;

  const match = /^Basic\s+(\S+)$/i.exec(authorization);
  if (!match) return null;

  let credentials: string;
  try {
    const decoded = Buffer.from(match[1], "base64");
    if (decoded.toString("base64") !== match[1]) return null;
    credentials = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
  } catch {
    return null;
  }

  const separator = credentials.indexOf(":");
  if (separator === -1) return null;

  return {
    username: credentials.slice(0, separator),
    password: credentials.slice(separator + 1),
  };
}

/**
 * Throttle bucket for one request.
 *
 * `x-forwarded-for` is populated by the Next.js server from the socket address
 * when the client does not send one; a client that sends its own value can move
 * its own bucket, but cannot spend another client's budget. Hashing keeps the
 * key fixed-size and free of attacker-controlled characters. Requests with no
 * address information share the `local` bucket, which is the single-user
 * loopback case this panel normally runs in.
 */
export function getWebAuthClientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim();
  const identity = forwarded || request.headers.get("x-real-ip")?.trim() || "";
  return identity
    ? createHash("sha256").update(identity, "utf8").digest("base64url").slice(0, 24)
    : "local";
}

export function isValidBasicAuthorization(
  authorization: string | null,
  password = process.env.OMP_WEB_PASSWORD,
): boolean {
  if (!isWebPasswordEnabled(password)) return false;

  const credentials = parseBasicCredentials(authorization);
  if (!credentials) return false;

  const usernameMatches = secretsEqual(credentials.username, OMP_WEB_AUTH_USERNAME);
  const passwordMatches = secretsEqual(credentials.password, password);
  return usernameMatches && passwordMatches;
}

/**
 * Authorize one request against whichever credential is in force — the
 * `OMP_WEB_PASSWORD` environment variable, or the hashed credential written by
 * the settings panel and `omp-portal --authenticated`.
 */
export function authorizeWebRequest(
  authorization: string | null,
  options: WebAuthStoreOptions = {},
): WebAuthDecision {
  const policy = resolveWebAuthPolicy(options);
  if (policy.mode === "open") return "allow";
  if (policy.mode === "unavailable") return "unavailable";

  const credentials = parseBasicCredentials(authorization);
  if (!credentials || !secretsEqual(credentials.username, OMP_WEB_AUTH_USERNAME)) {
    return "unauthorized";
  }
  // Check this client's throttle before spending scrypt. A parsed credential is
  // required first so unauthenticated page loads and missing headers never count.
  // State is per client, so one source's failures cannot lock out every user.
  const clientKey = options.clientKey ?? "";
  if (getWebAuthThrottleStatus(options.now, clientKey).locked) return "throttled";
  if (verifyWebPassword(credentials.password, { ...options, policy })) {
    clearWebAuthFailures(clientKey);
    return "allow";
  }
  recordWebAuthFailure(credentials.password, options.now, clientKey);
  return "unauthorized";
}
