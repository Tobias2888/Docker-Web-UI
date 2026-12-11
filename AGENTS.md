# Agent instructions

## Branches

- Never commit directly to `main`. Do all work on a branch, created before the first edit:
  `feat/<topic>` for features, `fix/<topic>` for bug fixes, `docs/<topic>` for documentation, `chore/<topic>` for the rest.
- Commit messages follow Conventional Commits (`feat: ...`, `fix: ...`, `docs: ...`, `chore: ...`).

## Releases

A merge into `main` publishes a new version, numbered with [semantic versioning](https://semver.org) (`MAJOR.MINOR.PATCH`):

- **MAJOR**: a breaking change (commits marked `!` or `BREAKING CHANGE:`)
- **MINOR**: new features (`feat:`)
- **PATCH**: fixes only (`fix:`, `docs:`, `chore:`)

When releasing:

1. Bump `version` in both `frontend/package.json` and `backend/package.json` to the same new version.
2. Merge the branch into `main`.
3. Tag the merge commit `vX.Y.Z` and push the tag along with `main`. Pushing the tag builds and publishes the image
   (`X.Y.Z`, `X.Y`, `X`, `latest`); a merge into `main` without a tag publishes nothing.
