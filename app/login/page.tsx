import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { authorizeWebRequest } from "@/lib/web-auth";
import { LoginForm } from "./LoginForm";

export const dynamic = "force-dynamic";

const AUTH_COOKIE_NAME = "omp_web_auth";

export default async function LoginPage() {
  // The auth cookie is HttpOnly, so a client-side `document.cookie` check can
  // never see it. Verify it here, where the server can read it.
  const cookieAuth = (await cookies()).get(AUTH_COOKIE_NAME)?.value;
  if (cookieAuth && authorizeWebRequest(cookieAuth) === "allow") {
    redirect("/");
  }
  return <LoginForm />;
}
