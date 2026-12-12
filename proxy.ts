import { NextResponse, type NextRequest } from "next/server";
import {
  isApiRequestAllowed,
  isApiRequestHostAllowed,
} from "@/lib/request-security";
import { authorizeWebRequest, getWebAuthClientKey, getWebAuthThrottleStatus } from "@/lib/web-auth";

/**
 * The password-recovery surface, and the only thing that answers without
 * credentials. It cannot hand out access on its own: the recovery code it mints
 * is printed on the server's console, never returned over HTTP.
 */
const RECOVERY_PAGE = "/recover";
const RECOVERY_API = "/api/web-access/recovery";

const LOGIN_API = "/api/web-access/login";
const LOGOUT_API = "/api/web-access/logout";
const LOGIN_PAGE = "/login";

/** Cookie name that carries a Basic Authorization value after sign-in. */
const AUTH_COOKIE_NAME = "omp_web_auth";

const AUTHENTICATE_HEADERS = {
  "Cache-Control": "no-store",
  "WWW-Authenticate": 'Basic realm="omp-portal", charset="UTF-8"',
};

/** Read credentials from the Basic Auth header or, failing that, from the
 * auth cookie that the login page sets. */
function getAuthorization(request: NextRequest): string | null {
  const cookieAuth = request.cookies.get(AUTH_COOKIE_NAME)?.value;
  if (cookieAuth) return cookieAuth;
  return request.headers.get("authorization");
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isApiRequest = pathname === "/api" || pathname.startsWith("/api/");
  const isTrustedRequest = isApiRequest
    ? isApiRequestAllowed(request)
    : isApiRequestHostAllowed(request);

  if (!isTrustedRequest) {
    if (!isApiRequest) {
      return new NextResponse("Untrusted request", { status: 403 });
    }
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  // Public auth-related endpoints — no credentials required so users can
  // sign in, sign out, and recover access even when locked out.
  if (
    pathname === RECOVERY_PAGE ||
    pathname === RECOVERY_API ||
    pathname === LOGIN_API ||
    pathname === LOGOUT_API ||
    pathname === LOGIN_PAGE
  ) {
    return NextResponse.next();
  }

  const authorization = getAuthorization(request);
  const clientKey = getWebAuthClientKey(request);
  const decision = authorizeWebRequest(authorization, { clientKey });

  if (decision === "unavailable") {
    const message = "Password access is enabled but the omp-portal credential file could not be read."
      + " Run `omp-portal --reset-password` on the server to set a new password.";
    return isApiRequest
      ? NextResponse.json({ error: message }, { status: 503, headers: { "Cache-Control": "no-store" } })
      : new NextResponse(message, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  if (decision === "throttled") {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(getWebAuthThrottleStatus(undefined, clientKey).retryAfterMs / 1000),
    );
    const message = `Too many failed sign-in attempts. Try again in ${retryAfterSeconds} seconds.`;
    const headers = { "Cache-Control": "no-store", "Retry-After": String(retryAfterSeconds) };
    return isApiRequest
      ? NextResponse.json({ error: message, retryAfterSeconds }, { status: 429, headers })
      : new NextResponse(message, { status: 429, headers });
  }

  if (decision === "unauthorized") {
    if (isApiRequest) {
      return NextResponse.json(
        { error: "Authentication required", loginPath: LOGIN_PAGE, recoveryPath: RECOVERY_PAGE },
        { status: 401, headers: AUTHENTICATE_HEADERS },
      );
    }
    // Redirect browser requests to the login page instead of showing the
    // native Basic Auth dialog.
    const url = request.nextUrl.clone();
    url.pathname = LOGIN_PAGE;
    return NextResponse.redirect(url, 302);
  }

  return NextResponse.next();
}

export const config = { matcher: ["/", "/recover", "/login", "/api/:path*"] };