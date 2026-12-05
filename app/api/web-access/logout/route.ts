import { NextRequest, NextResponse } from "next/server";

const AUTH_COOKIE_NAME = "omp_web_auth";

export async function POST(_request: NextRequest) {
  const response = NextResponse.json({ ok: true });
  response.cookies.set(AUTH_COOKIE_NAME, "", { maxAge: 0, path: "/" });
  return response;
}