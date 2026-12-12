import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const store = require("../bin/web-auth-store.js");

const STORED_PASSWORD = "a-long-enough-password";
/** Keeps scrypt cheap: these tests exercise the decision, not the cost factor. */
const PARAMS = { cost: 16, keyLength: 32 };

async function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), "omp-portal-auth-"));
  try {
    return await run({ file: join(dir, "omp-portal-auth.json"), env: {}, params: PARAMS });
  } finally {
    store.clearVerificationCache();
    store.clearWebAuthFailures();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function loadSubject() {
  return import("./web-auth.ts");
}

function authorization(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

test("enables password authentication only for a non-empty configured password", async () => {
  const { isWebPasswordEnabled } = await loadSubject();
  assert.equal(isWebPasswordEnabled(undefined), false);
  assert.equal(isWebPasswordEnabled(""), false);
  assert.equal(isWebPasswordEnabled("secret"), true);
});

test("accepts only the fixed pi username and configured password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("omp", "secret"), "secret"), true);
  assert.equal(isValidBasicAuthorization(authorization("admin", "secret"), "secret"), false);
  assert.equal(isValidBasicAuthorization(authorization("omp", "wrong"), "secret"), false);
});

test("supports UTF-8 passwords and colons in the password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const password = "口令:with:colons";
  assert.equal(isValidBasicAuthorization(authorization("omp", password), password), true);
});

test("rejects missing, malformed, and non-canonical authorization values", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const valid = authorization("omp", "secret");

  assert.equal(isValidBasicAuthorization(null, "secret"), false);
  assert.equal(isValidBasicAuthorization("Bearer token", "secret"), false);
  assert.equal(isValidBasicAuthorization("Basic !!!", "secret"), false);
  assert.equal(isValidBasicAuthorization(`${valid}!`, "secret"), false);
  assert.equal(isValidBasicAuthorization(
    `Basic ${Buffer.from("missing-separator", "utf8").toString("base64")}`,
    "secret",
  ), false);
});

test("does not authenticate when password protection is disabled", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("omp", ""), ""), false);
  assert.equal(isValidBasicAuthorization(authorization("omp", "secret"), undefined), false);
});

test("splits basic credentials on the first colon only", async () => {
  const { parseBasicCredentials } = await loadSubject();
  assert.deepEqual(parseBasicCredentials(authorization("omp", "a:b:c")), { username: "omp", password: "a:b:c" });
  assert.equal(parseBasicCredentials("Basic !!!"), null);
  assert.equal(parseBasicCredentials(null), null);
});

test("lets every request through while no password is configured", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    assert.equal(authorizeWebRequest(null, options), "allow");
  });
});

test("authorizes against the stored password", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);

    assert.equal(authorizeWebRequest(authorization("omp", STORED_PASSWORD), options), "allow");
    assert.equal(authorizeWebRequest(authorization("omp", "wrong-password"), options), "unauthorized");
    assert.equal(authorizeWebRequest(authorization("admin", STORED_PASSWORD), options), "unauthorized");
    assert.equal(authorizeWebRequest(null, options), "unauthorized");
  });
});

test("authorizes against OMP_WEB_PASSWORD ahead of the stored password", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const withEnv = { ...options, env: { OMP_WEB_PASSWORD: "environment-secret" } };

    assert.equal(authorizeWebRequest(authorization("omp", "environment-secret"), withEnv), "allow");
    assert.equal(authorizeWebRequest(authorization("omp", STORED_PASSWORD), withEnv), "unauthorized");
  });
});

test("stops refusing once the lock is switched off", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    store.setWebPasswordEnabled(false, options);

    assert.equal(authorizeWebRequest(null, options), "allow");
  });
});

test("reports an unreadable credential file rather than unlocking", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    writeFileSync(options.file, "{ not json");

    assert.equal(authorizeWebRequest(authorization("omp", STORED_PASSWORD), options), "unavailable");
  });
});

test("throttles distinct failed passwords and refuses a valid one during the lockout", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const base = 1_000_000;
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES; attempt += 1) {
      assert.equal(
        authorizeWebRequest(authorization("omp", `wrong-${attempt}`), { ...options, now: base + attempt * 1000 }),
        "unauthorized",
      );
    }

    const lockedAt = base + (store.THROTTLE_MAX_FAILURES - 1) * 1000;
    assert.equal(authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, now: lockedAt }), "throttled");
    const status = store.getWebAuthThrottleStatus(lockedAt);
    assert.equal(status.locked, true);
    assert.equal(status.retryAfterMs, store.THROTTLE_LOCKOUT_MS);

    const afterLockout = lockedAt + store.THROTTLE_LOCKOUT_MS + 1;
    assert.equal(authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, now: afterLockout }), "allow");
  });
});

test("counts a repeated identical credential once", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const at = { ...options, now: 2_000_000 };
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES * 3; attempt += 1) {
      assert.equal(authorizeWebRequest(authorization("omp", "stale-cookie"), at), "unauthorized");
    }
    assert.equal(store.getWebAuthThrottleStatus(at.now).locked, false);
  });
});

test("missing credentials do not consume the failure budget", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES * 2; attempt += 1) {
      assert.equal(authorizeWebRequest(null, options), "unauthorized");
    }
    assert.equal(store.getWebAuthThrottleStatus().locked, false);
  });
});

test("a successful sign-in resets the failure count", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const base = 3_000_000;
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES - 1; attempt += 1) {
      authorizeWebRequest(authorization("omp", `wrong-a-${attempt}`), { ...options, now: base + attempt });
    }
    assert.equal(
      authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, now: base + 100 }),
      "allow",
    );
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES - 1; attempt += 1) {
      assert.equal(
        authorizeWebRequest(authorization("omp", `wrong-b-${attempt}`), { ...options, now: base + 200 + attempt }),
        "unauthorized",
      );
    }
    assert.equal(store.getWebAuthThrottleStatus(base + 300).locked, false);
  });
});

test("scopes failed-attempt lockouts to the requesting client", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const base = 4_000_000;
    const attacker = { ...options, clientKey: "attacker" };
    for (let attempt = 0; attempt < store.THROTTLE_MAX_FAILURES; attempt += 1) {
      assert.equal(
        authorizeWebRequest(authorization("omp", `wrong-${attempt}`), { ...attacker, now: base + attempt }),
        "unauthorized",
      );
    }

    const now = base + 5_000;
    assert.equal(
      authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, clientKey: "legit", now }),
      "allow",
    );
    assert.equal(
      authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...attacker, now }),
      "throttled",
    );
    assert.equal(store.getWebAuthThrottleStatus(now, "attacker").locked, true);
    assert.equal(store.getWebAuthThrottleStatus(now, "legit").locked, false);
  });
});

test("derives a bounded throttle key from the request address", async () => {
  const { getWebAuthClientKey } = await loadSubject();
  const key = getWebAuthClientKey(new Request("http://127.0.0.1/", {
    headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
  }));
  assert.match(key, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(getWebAuthClientKey(new Request("http://127.0.0.1/")), "local");
});
