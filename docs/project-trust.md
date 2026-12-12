# Project trust in omp-portal

## Why omp-portal has a trust gate and `omp` does not

The `omp` CLI loads a repository's `.omp/extensions`, `.omp/hooks`, `.omp/tools`
and `.mcp.json` as a matter of course. That is safe by construction: you ran
`omp` inside that repository, which is itself the decision to execute it.

omp-portal reaches the same code from a browser tab. Clicking a project in the
sidebar — or having a session for it restored on page load — would otherwise
import and run repository-controlled code on the machine hosting the server,
without anything that reads as consent. So omp-portal keeps a trust store that omp
itself has no need for.

## What requires trust

Only resources omp *executes*:

| Kind | Paths |
| --- | --- |
| Extensions | `.omp/extensions`, `.pi/extensions`, `.claude/extensions`, `.agents/extensions` |
| Hooks | the `hooks/` directory under each of those config roots |
| Custom tools | the `tools/` directory under each of those config roots |
| MCP servers | `.mcp.json`, `.omp/.mcp.json`, `.omp/mcp.json`, `.claude/.mcp.json`, `.claude/mcp.json`, `.cursor/mcp.json` |

Skills, rules, prompts and `AGENTS.md` are **not** gated. They are data folded
into the system prompt, not modules the loader imports, and gating them would
break ordinary projects for no gain in execution safety. They remain a prompt-
injection surface, exactly as they are in the CLI.

That explicitly includes a project's `SYSTEM.md` and `APPEND_SYSTEM.md`
(`lib/session-system-prompt.ts`): omp-portal resolves them for a browser session
the way `omp` resolves them for a terminal one, trusted project or not. Gating
them would also be a boundary in name only — a project carrying nothing but
`.omp/APPEND_SYSTEM.md` never requires trust in the first place.

A project with none of the above never sees a prompt: `requiresTrust` is false
and the session loads on omp's normal path.

## What the gate actually does

When a project needs trust and has not been trusted, omp-portal still runs omp's
own discovery, then removes the project-local entries from the result before
handing it to `createAgentSession`:

- `preloadedExtensionPaths` — discovered extensions minus anything under the
  project root
- `preloadedCustomToolPaths` — discovered tools minus anything marked
  `level: "project"` or living under the project root
- `enableMCP: false` — MCP servers are processes omp would spawn from a
  project manifest

User-level extensions and tools in `~/.omp/agent` keep working throughout, so an
untrusted project is a *narrowed* session, not a crippled one.

## Where the decision is stored

`~/.omp/agent/omp-web-trusted-projects.json`, keyed by the project's real path
(symlinks resolved). It is written `0600` through the same atomic-replace helper
used for credentials. Deleting an entry revokes trust; deleting the file revokes
everything.

Trust is granted from the dialog omp-portal shows when you open such a project, and
takes effect immediately: granting it invalidates the model cache and destroys
any running session for that working directory so the next one starts with the
project's resources loaded.

## Relationship to the CLI

The store is omp-portal's own. Trusting a project in the browser does not change
what `omp` does in a terminal — the CLI already loads everything — and running
`omp` in a project does not mark it trusted for the browser.

## Residual risk: instructions are not sandboxed

The trust gate is an execution gate, not a sandbox. A project's `SYSTEM.md`,
`APPEND_SYSTEM.md`, `AGENTS.md`, skills and rules are loaded as data for both
trusted and untrusted projects, and the resulting agent still runs with the
server process's privileges. An untrusted repository can therefore attempt
prompt injection even though its extensions, hooks, tools and MCP servers stay
dormant. The toolbar shows when a project is in restricted mode, and the trust
dialog says explicitly that instructions still load. For work on code you do not
trust, run omp-portal with narrowly scoped mounts and no ambient credentials
(for example the Docker Compose example) instead of relying on the trust gate as
a security boundary.
