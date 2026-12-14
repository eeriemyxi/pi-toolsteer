# Agent instructions

Rules for agents working in this repository. They cover commits and releases; use normal judgement for code changes.

## Before committing

- Run `bun test`. The suite needs no install step.
- Keep one logical change per commit. Do not mix a release bump with feature work.
- Do not commit `node_modules`, local config, secrets or generated files that are not already tracked.
- Documentation and user-facing strings use a plain hyphen (`-`) instead of an em dash (`—`).
- If a change touches example output in `README.md`, confirm it still matches what `src/` prints.

## Commit messages

Use Conventional Commits, imperative, lowercase after the type, no trailing period:

```
feat: add a rule for pip install
fix: stop flagging a bare ls inside a pipeline
docs: correct the install snippet
chore: 0.1.2
```

Common types: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`. Add a scope when it helps (`fix(matcher): ...`).

Do not amend or force-push commits that are already on `main`.

## Releasing and publishing

Publishing runs through `.github/workflows/publish.yml` on a `v*` tag, using npm trusted publishing. Do not run `npm publish` locally. The workflow rejects a tag whose version does not match `package.json` and a version that is already on the registry.

1. Start from a clean `main` that is level with `origin/main`.
2. Choose the next semver version. A docs-only change still bumps the patch, because `README.md` ships in the package.
3. Set `"version"` in `package.json`. Use `npm version <patch|minor|major> --no-git-tag-version` or edit it by hand, so no commit or tag is created yet.
4. Add a `## [X.Y.Z]` section to `CHANGELOG.md` with the user-visible changes.
5. Run `bun test`.
6. Commit the release: `chore: X.Y.Z`.
7. Create an annotated tag on that commit: `git tag -a vX.Y.Z -m "vX.Y.Z"`. The tag must be `v` plus the exact `package.json` version.
8. Push the branch first, then the tag: `git push origin main && git push origin vX.Y.Z`.
9. Watch the run: `gh run watch`. Then confirm the release exists: `npm view pi-toolsteer@X.Y.Z version`.
10. Never move, reuse or delete a published tag. If the run fails, fix the problem and release the next patch version.
