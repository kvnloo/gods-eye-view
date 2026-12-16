# Agent instructions

## Fork factory (kvnloo/gods-eye-view)

These rules apply to agents working on the `kvnloo/gods-eye-view` fork. The full
rules, evidence and commands are in [CONTRIBUTING-FACTORY.md](CONTRIBUTING-FACTORY.md).

- Branch from `origin/staging`; open PRs into `nightly`. Never commit to `main`
  (upstream mirror) or `staging` (promotion only).
- One feature per PR with exactly one `feature:<slug>` label.
- Every feature is default-off behind its own flag: query parameter
  `?<camelSlug>=1`, or build-time config `VITE_GEV_<SLUG>=1`, read in the
  feature's own module. No shared flag registry.
- Prefer new files. Touch at most 4 hot entries (`scripts/factory/hot-files.json`:
  `docs/CURRENT-STATE.md`, `scripts/package-boundaries.json`,
  `scripts/format-scope.json`, `CHANGELOG.md`, `package.json`/lockfile,
  `src/i18n/locales/*`, `DATA_SOURCES.md`, `README.md`). Never edit
  `CHANGELOG.md`; add `changelog.d/<pr>-<slug>.md`.
- No drive-by reformatting or cleanup in feature commits.
- Conventional commits `type(scope): subject`; each commit builds on its own; no
  merge commits inside a feature branch (rebase instead).
- Before asking for review run
  `python3 scripts/factory/hot_files.py --base origin/nightly --head HEAD` and
  `python3 scripts/factory/build_each_commit.py --base origin/nightly --head HEAD`.
- `python3 scripts/upstream-port.py feature:<slug>` is a local dry run only; it
  never pushes or comments.

## Two-Lane policy (approved by Kevin)

Pick the lane before you branch. Full rules: "Two-Lane policy" in
[CONTRIBUTING-FACTORY.md](CONTRIBUTING-FACTORY.md).

- **Track A, upstream-eligible** (`bilawalsidhu/gods-eye-view:main`): branch
  from fresh `upstream/main` (fetched <24h ago), push the branch to the fork,
  and open a small PR upstream (<= 350 LOC target, 600 LOC hard ceiling). It
  needs a production caller, no `?flag=1` on fixes, and zero fork-only infra.
  Every upstream write (push, PR, comment) needs Kevin's per-PR OK first, a
  passing `contrib-rsi preflight`, `wide_orchestrator.py gate-pr`, and the
  local gates (`build`, `test`, `check:boundaries`, `format:check`,
  `test:track`). Never post upstream on your own.
- **Track B, fork product** (`kvnloo/gods-eye-view`): city builder,
  wintercats/dreamloop, cast/TV, mobile shell, OSINT/synergy.ai interface,
  civ/humanitarian waves, human history atlas, `octave_work/` harness. Lives on
  `nightly` -> `staging` with `?flag=1`, `feature:<slug>`, `hot_files <= 4`
  (the fork rules above). It moves to Track A only when Kevin picks a slice.
- The `oss-factory-gev` cron is retired and posts nothing. Do not reference
  upstream issue or PR numbers in fork commits or PRs (it creates upstream
  backlinks).
