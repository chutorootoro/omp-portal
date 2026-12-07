import { NextRequest, NextResponse } from "next/server";
import { authorizeWebRequest, getWebAuthThrottleStatus, OMP_WEB_AUTH_USERNAME } from "@/lib/web-auth";

const AUTH_COOKIE_NAME = "omp_web_auth";

export async function POST(request: NextRequest) {
  let body: { username?: string; password?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { username, password } = body;
  if (!username || !password) {
    return NextResponse.json({ error: "Username and password are required" }, { status: 400 });
  }

  // Build a Basic Authorization header and verify it through the same path
  // the middleware uses, so the stored credential / OMP_WEB_PASSWORD env var
  // are honoured identically.
  const basicAuth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const decision = authorizeWebRequest(basicAuth);

  if (decision === "throttled") {
    const retryAfterSeconds = Math.max(1, Math.ceil(getWebAuthThrottleStatus().retryAfterMs / 1000));
    return NextResponse.json(
      { error: "Too many failed sign-in attempts", retryAfterSeconds },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(retryAfterSeconds) } },
    );
  }

  if (decision !== "allow") {
    return NextResponse.json(
      { error: "Invalid credentials" },
      { status: 401, headers: { "WWW-Authenticate": 'Basic realm="omp-portal", charset="UTF-8"' } },
    );
  }

  // Issue a short-lived cookie that carries the Basic header so the
  // middleware can authenticate browser requests without the native dialog.
  const response = NextResponse.json({ ok: true });
  response.cookies.set(AUTH_COOKIE_NAME, basicAuth, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
  return response;
}