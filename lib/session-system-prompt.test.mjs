import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { resolveSessionSystemPrompts } = await jiti.import("./session-system-prompt.ts");
const { buildSystemPrompt } = await jiti.import("@oh-my-pi/pi-coding-agent/system-prompt");

/**
 * A project directory for prompt-file discovery. omp 19.3 narrowed project
 * config roots to `.omp` (the `.claude`/`.codex`/`.gemini` roots are no longer
 * imported), so these tests only exercise the project-level lookup the SDK
 * itself owns; user-level resolution is delegated to `getAgentDir()`.
 */
async function createFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-portal-system-prompt-"));
  const cwd = join(root, "project");
  await mkdir(cwd, { recursive: true });

  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  return { cwd };
}

async function writeProjectFile(cwd, relativePath, content) {
  const target = join(cwd, relativePath);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content);
}

test("a session for a cwd with .omp/APPEND_SYSTEM.md carries the appended prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "Always answer in haiku.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "Always answer in haiku.\n");
  assert.equal(resolved.systemPrompt, undefined);
});

test("SYSTEM.md resolves as the custom system prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/SYSTEM.md", "You are a release bot.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.systemPrompt, "You are a release bot.\n");
  assert.equal(resolved.appendPrompt, undefined);
});

test("resolution is per-cwd, so one server serves projects with different prompts", async (t) => {
  const { cwd: first } = await createFixture(t);
  const { cwd: second } = await createFixture(t);
  await writeProjectFile(first, ".omp/APPEND_SYSTEM.md", "first project\n");
  await writeProjectFile(second, ".omp/APPEND_SYSTEM.md", "second project\n");

  assert.equal((await resolveSessionSystemPrompts(first)).appendPrompt, "first project\n");
  assert.equal((await resolveSessionSystemPrompts(second)).appendPrompt, "second project\n");
});

test("a project with no prompt files leaves the session on omp's default prompt", async (t) => {
  const { cwd } = await createFixture(t);

  assert.deepEqual(await resolveSessionSystemPrompts(cwd), {
    systemPrompt: undefined,
    appendPrompt: undefined,
  });
});

test("an untrusted project's prompt files still load — they are data, not code", async (t) => {
  const { cwd } = await createFixture(t);
  // `.omp/extensions` is what makes a project require trust; a prompt file is
  // deliberately outside that gate (see docs/project-trust.md).
  await mkdir(join(cwd, ".omp", "extensions"), { recursive: true });
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "untrusted but loaded\n");

  const resolved = await resolveSessionSystemPrompts(cwd);

  assert.equal(resolved.appendPrompt, "untrusted but loaded\n");
});

test("the resolved append prompt is folded into the rendered system prompt", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/APPEND_SYSTEM.md", "Ship notes go in CHANGELOG.md.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);
  // What `createAgentSession` does with `appendSystemPrompt`, minus the session:
  // the prompt a session for this cwd ends up carrying.
  const { systemPrompt } = await buildSystemPrompt({
    cwd,
    resolvedAppendSystemPrompt: resolved.appendPrompt,
  });

  assert.ok(systemPrompt.join("\n").includes("Ship notes go in CHANGELOG.md."));
});

test("the resolved SYSTEM.md replaces the default prompt body", async (t) => {
  const { cwd } = await createFixture(t);
  await writeProjectFile(cwd, ".omp/SYSTEM.md", "You only write commit messages.\n");

  const resolved = await resolveSessionSystemPrompts(cwd);
  const { systemPrompt } = await buildSystemPrompt({
    cwd,
    resolvedCustomPrompt: resolved.systemPrompt,
  });

  assert.ok(systemPrompt.join("\n").includes("You only write commit messages."));
});
