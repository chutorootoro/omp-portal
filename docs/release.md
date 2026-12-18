# Release Checklist

This repo publishes these artifacts for each release:

- npm package: `@chutorootoro/omp-portal` (optional, gated by `PUBLISH_NPM`)
- GitHub Release: `chutorootoro/omp-portal`
- Per-platform server update archives on the GitHub Release:
  `omp-portal-<version>-<platform>-<arch>.tar.gz` and matching `.sha256`

Use this checklist from a clean `main` checkout.

## Optional npm publishing

A version tag matching `v*` starts `.github/workflows/publish-npm.yml`, but its
job is skipped unless the repository variable `PUBLISH_NPM` is `true`. The
workflow:

1. Checks that the tag version matches `package.json`.
2. Installs dependencies with Bun and runs the production build.
3. Publishes `@chutorootoro/omp-portal` to npm with provenance.

Before enabling it, create the `@chutorootoro` npm scope and configure trusted
publishing for `@chutorootoro/omp-portal`:

- workflow file: `.github/workflows/publish-npm.yml`
- GitHub environment: `npm`
- publisher: GitHub Actions

The npm package must be configured to trust this repository and workflow, and
the repository's `npm` environment must permit the release job to run. No npm
token is stored in GitHub Actions. Set the repository variable
`PUBLISH_NPM=true` only after that setup.


## Automated omp dependency releases

`.github/workflows/update-omp.yml` checks the latest stable `oh-my-pi` release
and opens a dependency PR when the runtime packages change. The PR also bumps
the `@chutorootoro/omp-portal` version: a patch for a refresh within the same `oh-my-pi` major,
a minor when the major changes (omp-portal serves omp's own SDK in-process, so a
new major moves that surface under its users too). After that PR is merged, the
workflow creates the matching `v<version>` GitHub tag and release, with the
updated `oh-my-pi` version in the release notes, then dispatches the npm publish
workflow for that tag.

The workflow verifies the bump with `bun run typecheck` and `bun test` before
opening the PR, but a failure there does not fail the run: a breaking upstream
release is exactly when the update most needs to be seen, so the PR is opened as
a **draft** carrying the failure instead. Take the draft, make omp-portal compatible
on that branch, then mark it ready. A release tagged upstream but not yet on npm
is likewise not a failure — the hourly schedule retries it.

After creating the release, the workflow dispatches
`.github/workflows/publish-server-artifact.yml` (manual releases trigger it via
`release: published`, or can dispatch it with a tag). The workflow builds
`.next` once on Ubuntu, then runs `bun scripts/package-update-artifact.mjs` for
Linux (x64/arm64), macOS (x64/arm64), and Windows x64 with `--os`/`--cpu`
overrides so each archive carries the matching production `node_modules`, and
uploads each `omp-portal-<version>-<platform>-<arch>.tar.gz` and its
`.sha256` to the release. The panel's update button downloads that artifact,
verifies the checksum, swaps `.next` (plus `bin`, `public`, `package.json`,
`next.config.ts`, and production `node_modules`) from `.next-update`, and
restarts — hosts never run `bun install` or a Next/TypeScript build.

The repository must allow Actions to open pull requests: **Settings → Actions →
General → Workflow permissions → Allow GitHub Actions to create and approve pull
requests**. With it off, the run still pushes `automation/omp-<version>` but
fails at the *Open or update the dependency PR* step with
`GitHub Actions is not permitted to create or approve pull requests`.

## 1. Preflight

```bash
git status --short --branch
git log --oneline --decorate -5
gh auth status
npm whoami
bun --version   # the published .next is built with Bun; engines.bun requires 1.3.14+
node -e "const p=require('./package.json'); console.log(p.version)"
```

Expected:

- `git status` is clean, or only contains changes you intentionally plan to release.
- GitHub is authenticated as an account that can push and create releases.
- npm is authenticated as an account that can publish `@chutorootoro/omp-portal`.

## 2. Publish to npm

```bash
npm run release
```

The release script runs:

```bash
npm version patch --no-git-tag-version && npm run build && npm publish --access public
```

Notes:

- This bumps `package.json`. The repository is Bun-only and has no npm lockfile.
- It intentionally runs a production build. Do not run `next build` during normal development; release work is the exception.
- If `npm view @chutorootoro/omp-portal version` briefly shows the previous version, check the exact version instead:

```bash
npm view @chutorootoro/omp-portal@<version> version --registry https://registry.npmjs.org/
npm view @chutorootoro/omp-portal versions --json --registry https://registry.npmjs.org/
```

## 3. Commit the Version Bump

Replace `<version>` with the new package version, for example `0.7.5`.

```bash
git diff -- package.json
git add package.json
git commit -m "Release v<version>"
```

## 4. Tag and Push

```bash
git tag -a v<version> -m "v<version>"
git push origin main --tags
```

Confirm the tag does not already exist before creating it when unsure:

```bash
git ls-remote --tags origin v<version>
gh release view v<version> --repo chutorootoro/omp-portal
```

## 5. Generate Release Notes from Commits

Use the previous release tag as the base.

```bash
git log --oneline --decorate v<previous>..v<version>
git log --format='%h%x09%s%n%b' v<previous>..v<version>
git diff --stat v<previous>..v<version>
```

Write the release notes from those commits, not from memory. Include both Chinese and English sections. Keep commit hashes next to each item when useful.

Suggested structure:

```markdown
## 中文

基于 `v<previous>..v<version>` 的提交整理。

### 新增

- ...

### 修复

- ...

### 改进

- ...

### 内部调整

- 发布 npm 包 `@chutorootoro/omp-portal@<version>`。

## English

Prepared from commits in `v<previous>..v<version>`.

### Added

- ...

### Fixed

- ...

### Improved

- ...

### Internal

- Published npm package `@chutorootoro/omp-portal@<version>`.
```

## 6. Create or Update the GitHub Release

Create a new release:

```bash
gh release create v<version> \
  --repo chutorootoro/omp-portal \
  --verify-tag \
  --title "v<version>" \
  --notes-file release-notes.md
```

If the release already exists and only the notes need updating:

```bash
gh release edit v<version> \
  --repo chutorootoro/omp-portal \
  --notes-file release-notes.md
```

You can avoid a temporary file by passing notes through stdin:

```bash
gh release edit v<version> --repo chutorootoro/omp-portal --notes-file - <<'EOF'
## 中文

...

## English

...
EOF
```

## 7. Final Verification

```bash
gh release view v<version> --repo chutorootoro/omp-portal
npm view @chutorootoro/omp-portal@<version> version --registry https://registry.npmjs.org/
git status --short --branch
git log --oneline --decorate -3
```

Expected:

- GitHub Release exists and is not a draft unless intentionally published as one.
- npm exact version resolves.
- `main` is aligned with `origin/main`.
- `HEAD` points at the release commit and `v<version>` tag.
