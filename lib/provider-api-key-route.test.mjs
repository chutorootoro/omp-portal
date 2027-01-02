import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("API key saves go through omp's AuthStorage, not a network catalog refresh", async () => {
  const source = await readFile(new URL("../app/api/auth/api-key/[provider]/route.ts", import.meta.url), "utf-8");

  // omp keeps credentials in `agent.db`; writing through AuthStorage shares the
  // CLI's store and lock, and avoids the unbounded catalog refresh a login()
  // call would trigger.
  assert.doesNotMatch(source, /\.login\(/);
  assert.match(source, /authStorage\.credentials\.set\(provider, \{ type: "api_key"/);
  assert.match(source, /authStorage\.credentials\.remove\(provider\)/);
});

test("saving is refused when a higher-priority auth source would shadow the key", async () => {
  const source = await readFile(new URL("../app/api/auth/api-key/[provider]/route.ts", import.meta.url), "utf-8");
  const postSource = source.slice(source.indexOf("export async function POST"));

  // A models.yml apiKey ("config") or runtime override ("runtime") outranks the
  // agent.db row; saving must fail loudly instead of reporting success for a
  // key requests would never send.
  assert.match(postSource, /authStorage\.keys\.source\(provider\)/);
  assert.match(postSource, /origin\?\.kind === "config"/);
  assert.match(postSource, /origin\?\.kind === "runtime"/);
  assert.match(postSource, /status:\s*409/);
  // The refusal must be reported before any credential write.
  assert.ok(postSource.indexOf("status: 409") < postSource.indexOf("authStorage.credentials.set"));
  // The 409 block interpolates only the provider id and source kind — never
  // a key value or the submitted apiKey.
  const refusalBlock = postSource.slice(postSource.indexOf('return NextResponse.json('), postSource.indexOf("status: 409"));
  assert.doesNotMatch(refusalBlock, /\$\{apiKey\}|credential\.key|getApiKey|peekApiKey/);
  assert.match(refusalBlock, /\$\{provider\}/);
});

test("the API key status endpoint never returns the stored key", async () => {
  const source = await readFile(new URL("../app/api/auth/api-key/[provider]/route.ts", import.meta.url), "utf-8");
  const getSource = source.slice(source.indexOf("export async function GET"), source.indexOf("export async function POST"));

  assert.doesNotMatch(getSource, /getApiKey|peekApiKey|credential\.key/);
  assert.match(getSource, /configured: authStorage\.keys\.source\(provider\) !== undefined/);
});
