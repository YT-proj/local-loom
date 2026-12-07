# One-Command Install Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** planned 07/12/2026, not started. The owner asked to keep it for later.

**Goal:** Colleagues install or update Local Loom by pasting one command into Terminal.

**Architecture:** A zsh script, `install.sh`, at the repo root, fetched from GitHub's raw URL and run with `/bin/zsh -c "$(curl ...)"`. It installs what is missing with Homebrew, clones or fast-forwards the code, then runs the existing `desktop/build.sh`. Behaviour is tested black-box from Node's test runner with fake commands on `PATH` and a local fixture git repo.

**Tech Stack:** zsh, Homebrew, git, `node:test` (already used by `npm test`). No npm packages.

**Spec:** `docs/superpowers/specs/2026-12-07-one-command-install-design.md`

## Global Constraints

- The command, exactly: `/bin/zsh -c "$(curl -fsSL https://raw.githubusercontent.com/YT-proj/local-loom/main/install.sh)"`
- macOS 13 or later; stop on anything older before installing anything.
- Default folder `~/local-loom`; default repo `https://github.com/YT-proj/local-loom.git`.
- Recordings (`library/`) are never touched; updates use `git pull --ff-only` only.
- Every step prints what it is doing. Copy uses Australian spelling and no em dashes.
- Environment overrides (also used by the tests): `LOOM_DIR`, `LOOM_REPO`, `LOOM_NO_INSTALL=1` (build with `--no-install`, do not open the app), `LOOM_BREW_SEARCH` (space-separated candidate paths for `brew`, default `/opt/homebrew/bin/brew /usr/local/bin/brew`).

## Review Focus

1. Run as `curl ... | zsh` on a Mac without Homebrew: stdin is not a terminal, so Homebrew's installer cannot ask for the password. Expect a stop with the correct command printed, before anything is downloaded. (Task 1 test `refuses to install Homebrew without a terminal`.)
2. Rerun after the colleague changed files or the history diverged: expect a stop saying it could not update, with no build. (Task 1 test `stops when the update cannot fast-forward`.)
3. `~/local-loom` already exists and is something else: expect a stop with the folder untouched. (Task 1 test `stops when the folder is something else`.)
4. Rerunning the command many times: `~/.zprofile` must get the Homebrew line once only. (Task 1 test `adds Homebrew to ~/.zprofile once`.)
5. Homebrew installed but not on `PATH` (new Terminal not opened yet, or Intel `/usr/local`): expect it found through `LOOM_BREW_SEARCH`. (Covered by every Task 1 test, which finds the fake `brew` only through `LOOM_BREW_SEARCH`.)

Not testable here, check by hand on the first colleague's Mac: a Mac with no Homebrew (Homebrew's own installer, which also installs the command line tools); the `xcode-select --install` wait when Homebrew exists but the tools do not.

---

### Task 1: `install.sh` with black-box tests

**Files:**
- Create: `install.sh` (executable, `#!/bin/zsh`, `set -euo pipefail`)
- Create: `test/install.test.js`

**Interfaces:**
- Consumes: `desktop/build.sh [--no-install]` (exists; prints `Built …` and, without the flag, installs to `~/Applications/Local Loom.app`).
- Produces: `install.sh`, exit 0 on success, exit 1 on every stop. Stop messages contain these exact phrases, which the tests and docs rely on:
  - `Local Loom needs macOS 13 or later.`
  - `is not a Local Loom download` (prefixed by the folder path)
  - `could not update` (with the folder path and "Your recordings are safe.")
  - `Homebrew needs a terminal to ask for your password. Run this instead:` followed by the command from Global Constraints.

**Behaviour, in order** (from the spec): read `sw_vers -productVersion`, stop if major < 13 → find `brew` via `command -v brew` then each path in `LOOM_BREW_SEARCH`; if none: stop with the terminal message when `[[ ! -t 0 ]]`, else run Homebrew's official installer (`/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"`) and search again → `eval "$("$BREW" shellenv)"`; append `eval "$(<brew path> shellenv)"` to `~/.zprofile` unless the file already contains `brew shellenv` → if `xcode-select -p` fails, run `xcode-select --install` and poll `xcode-select -p` every 5 s → `"$BREW" install node ffmpeg` → warn (no stop) if neither `/Applications/Google Chrome.app` nor `~/Applications/Google Chrome.app` exists → if `LOOM_DIR` missing: `git clone "$LOOM_REPO" "$LOOM_DIR"`; if it is a git repo whose `origin` URL equals `LOOM_REPO`: `git -C "$LOOM_DIR" pull --ff-only` (stop with `could not update` on failure); otherwise stop with `is not a Local Loom download` → run `"$LOOM_DIR/desktop/build.sh"` (with `--no-install` when `LOOM_NO_INSTALL=1`) → unless `LOOM_NO_INSTALL=1`, `open "$HOME/Applications/Local Loom.app"` → print the next steps: press ⌥⇧L; allow Local Loom to control Chrome; allow camera and microphone; allow Chrome to record the screen, then quit and reopen Chrome.

**Test harness** (top of `test/install.test.js`): each test makes a temp dir with `home/`, `bin/` and a fixture repo. Fakes in `bin/`, each appending `<name> <args>` to `$FAKE_LOG`: `sw_vers` (prints `$FAKE_MACOS`), `xcode-select` (`-p` exits 0), `open`, `curl`. The fake `brew` lives at `<tmp>/brew/bin/brew` (reached only through `LOOM_BREW_SEARCH`); `brew shellenv` prints `export HOMEBREW_PREFIX=<tmp>/brew`. The fixture repo is `git init` + an executable stub `desktop/build.sh` that logs `build <args>`, committed; `LOOM_REPO` is its path. Run with `spawnSync('/bin/zsh', ['install.sh'], { env: { HOME, PATH: '<tmp>/bin:/usr/bin:/bin', FAKE_LOG, FAKE_MACOS: '15.1', LOOM_DIR: '<home>/local-loom', LOOM_REPO, LOOM_BREW_SEARCH } })`. Default stdin for spawnSync is a pipe, which is "not a terminal".

- [ ] **Step 1: Write the failing tests**

```js
test('stops on macOS older than 13')            // FAKE_MACOS '12.7.4' → status 1; output has 'Local Loom needs macOS 13 or later.'; log has no 'brew'
test('fresh install clones, installs tools, builds and opens')
                                                 // status 0; log has 'brew install node ffmpeg', 'build ' (no flag), 'open <home>/Applications/Local Loom.app'; <home>/local-loom/.git exists
test('LOOM_NO_INSTALL builds without installing or opening')
                                                 // log has 'build --no-install'; log has no 'open '
test('rerun updates with git pull')             // run, add a commit to the fixture, run again → git -C <home>/local-loom rev-parse HEAD equals the fixture HEAD
test('stops when the folder is something else') // <home>/local-loom holds notes.txt, not a repo → status 1; output has 'is not a Local Loom download'; notes.txt unchanged; no 'build' in log
test('stops when the update cannot fast-forward')
                                                 // commit in both the fixture and <home>/local-loom → status 1; output has 'could not update'; no 'build' in log after the first run
test('adds Homebrew to ~/.zprofile once')       // run twice → <home>/.zprofile contains 'brew shellenv' exactly once
test('refuses to install Homebrew without a terminal')
                                                 // LOOM_BREW_SEARCH '' → status 1; output has the terminal message and the full command; log has no 'curl'
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test test/install.test.js`
Expected: 8 failures (install.sh does not exist).

- [ ] **Step 3: Write `install.sh`** following "Behaviour, in order" above; `chmod +x install.sh`.

- [ ] **Step 4: Run the tests**

Run: `node --test test/install.test.js && npm test`
Expected: 8 pass, then the full suite passes (11 tests).

- [ ] **Step 5: Commit**

```bash
git add install.sh test/install.test.js
git commit -m "Add one-command installer"
```

### Task 2: Docs, real-world check and release

**Files:**
- Modify: `README.md` (section "Install"; section "Updating")
- Modify: `INSTALL.md` (new top section; current steps move under "Manual install"; section "Updating")

**Interfaces:**
- Consumes: `install.sh` and its exact stop phrases from Task 1.

- [ ] **Step 1: README.** Replace the "Short version" block under Install with the one command and one line: "Run it again any time to update." Keep the link to INSTALL.md and the requirements line. Replace the Updating block with the same command.

- [ ] **Step 2: INSTALL.md.** New first section "Quick install": open Terminal, paste the command, enter your Mac password when asked (Homebrew, first time only), then section 7's permissions. Rename the existing steps 1 to 6 "Manual install (if the quick install fails)". Updating: "Run the quick install command again." Add three troubleshooting entries quoting the stop phrases: not a Local Loom download (rename or move that folder, or set `LOOM_DIR`), could not update (run `git -C ~/local-loom status` or ask the owner), needs a terminal (use the command exactly as written).

- [ ] **Step 3: Commit and push** (ask the owner before pushing; the repo is public).

```bash
git add README.md INSTALL.md docs/superpowers
git commit -m "Docs: one-command install"
git push
```

- [ ] **Step 4: Real-world check against GitHub, without touching the installed app**

Run: `LOOM_DIR="$TMPDIR/loom-check" LOOM_NO_INSTALL=1 /bin/zsh -c "$(curl -fsSL https://raw.githubusercontent.com/YT-proj/local-loom/main/install.sh)"`
Expected: Homebrew steps report already installed; clone succeeds; output ends with `Built …/loom-check/dist/Local Loom.app` and the next steps; `~/Applications/Local Loom.app` is unchanged. Then run the same command again: it reports an update and builds again. Then `rm -rf "$TMPDIR/loom-check"`.
