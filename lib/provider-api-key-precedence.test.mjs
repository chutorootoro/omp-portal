import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/**
 * End-to-end precedence check against the real omp SDK, in a throwaway agent
 * directory: a models.yml apiKey outranks a key saved through the
 * /api/auth/api-key endpoint, so the panel must edit models.yml for such
 * providers — and once models.yml carries the new key, new sessions resolve
 * it. Guards the regression where the UI reported "Saved" while requests kept
 * sending the old config key (TokenRouter 401).
 */

const PROVIDER = "tokenrouter";
const KEY_A = "omp-portal-test-key-A";
const KEY_B = "omp-portal-test-key-B";

function writeModelsConfig(dir, apiKey) {
  writeFileSync(join(dir, "models.yml"), `providers:
  ${PROVIDER}:
    baseUrl: https://example.invalid/v1
    apiKey: ${apiKey}
    api: openai-completions
    models:
      - id: some-model
`);
}

async function buildRuntime(dir) {
  const { discoverAuthStorage, ModelRegistry } = await import("@oh-my-pi/pi-coding-agent");
  const authStorage = await discoverAuthStorage(dir);
  const modelRegistry = new ModelRegistry(authStorage, join(dir, "models.yml"));
  await modelRegistry.refresh("offline");
  return { authStorage, modelRegistry };
}

test("models.yml key wins over a saved API key, and editing models.yml changes the resolved key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-portal-key-precedence-"));
  try {
    writeModelsConfig(dir, KEY_A);
    let runtime = await buildRuntime(dir);

    // What POST /api/auth/api-key/[provider] does for key B:
    await runtime.authStorage.credentials.set(PROVIDER, { type: "api_key", key: KEY_B, source: "login" });

    // …and the trap: the config key keeps winning, so the UI must not offer
    // this provider in the API-key editor (lib/provider-listing.ts).
    assert.equal(runtime.authStorage.keys.source(PROVIDER)?.kind, "config");
    assert.equal(await runtime.authStorage.keys.get(PROVIDER), KEY_A);

    // The fix path: the key is edited in models.yml (Models panel → Custom
    // providers → PUT /api/models-config), then the runtime is rebuilt —
    // exactly what invalidateOmpRuntime() does. New sessions resolve B.
    writeModelsConfig(dir, KEY_B);
    runtime = await buildRuntime(dir);
    assert.equal(await runtime.authStorage.keys.get(PROVIDER), KEY_B);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
