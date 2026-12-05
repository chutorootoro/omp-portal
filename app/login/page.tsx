"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("omp");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // If already authenticated via cookie, redirect away immediately.
  useEffect(() => {
    const cookies = document.cookie.split(";");
    const authCookie = cookies.find((c) => c.trim().startsWith("omp_web_auth="));
    if (authCookie) {
      router.replace("/");
    }
  }, [router]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch("/api/web-access/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

      if (res.ok) {
        router.replace("/");
      } else {
        const data = await res.json();
        setError(data.error || "Invalid credentials");
      }
    } catch {
      setError("Failed to connect. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
    <div className="glow" />
    <div className="container">
      <div className="card">
        <h1>Sign in</h1>
        <p className="subtitle">
          Authenticate with username <span style={{ color: "var(--accent-blue)" }}>omp</span> and your password.
        </p>

        <form onSubmit={handleSubmit}>
          <label htmlFor="username">Username</label>
          <input
            id="username"
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
          <div className="hint">Fixed: omp</div>

          <label htmlFor="password" style={{ marginTop: "16px" }}>
            Password
          </label>
          <input
            id="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />

          <div className="actions">
            <button type="submit" disabled={submitting}>
              {submitting ? "Signing in…" : "Sign in"}
            </button>
          </div>

          {error && (
            <div className="status error" style={{ display: "block" }}>
              {error}
            </div>
          )}
        </form>

        <div className="footer">omp-portal</div>
      </div>
    </div>
    </>
  );
}