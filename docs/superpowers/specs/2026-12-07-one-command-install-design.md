# One-command install: design

Date: 07/12/2026. Size: small change.

## Intent
Colleagues install Local Loom by pasting one command into Terminal, instead of following 7 steps. Running the same command again updates it.

## Goals, non-goals, anti-goals
- Goal: one paste installs everything missing, builds the menu bar app and opens it.
- Goal: safe to rerun; a rerun updates the code and rebuilds, and never touches recordings.
- Non-goal: a downloadable app with no Terminal at all (considered, not chosen).
- Non-goal: installing Google Chrome; the installer only checks for it.
- Anti-goal: anything that changes a colleague's setup without saying so (each step prints what it is doing).

## Approaches
1. Downloadable app (DMG with Node.js and ffmpeg inside): no Terminal, but without a paid Apple Developer account every colleague has to approve it once in System Settings, and it needs a packaging pipeline and ffmpeg licence notices. Not chosen.
2. One-command installer script (chosen by the owner): quick to build, keeps updates to a rerun; still uses Terminal, Homebrew and a password prompt the first time.

## Design
Command, in README and INSTALL.md:

```sh
/bin/zsh -c "$(curl -fsSL https://raw.githubusercontent.com/YT-proj/local-loom/main/install.sh)"
```

This form keeps the keyboard connected, so the Homebrew password prompt works (piping into zsh would not).

`install.sh` at the repo root, in order:
1. Check macOS 13 or later; stop with a clear message if older.
2. Homebrew: use it if present (`/opt/homebrew` or `/usr/local`); otherwise run Homebrew's official installer, which also installs Apple's command line tools. Add Homebrew to `~/.zprofile` if it is not already there.
3. If Homebrew is present but the command line tools are not, start `xcode-select --install` and wait for it to finish.
4. `brew install node ffmpeg` (already installed ones are skipped).
5. Warn, without stopping, if Google Chrome is not in Applications.
6. Code in `~/local-loom` (override with `LOOM_DIR`): clone if missing; `git pull --ff-only` if it is this project; stop with a message if the folder is something else.
7. Run `desktop/build.sh`, then open the app and print the three first-run permissions.

Docs: README "Install" becomes the one command. INSTALL.md leads with it, keeps the manual steps as a fallback, and "Updating" becomes "run the same command again".

## Testing
- Syntax check of the script.
- Run it on this Mac against a temporary folder, with the app install step skipped, so the owner's installed app is untouched.
- Not testable here: a Mac with no Homebrew. That path relies on Homebrew's own installer.

## Left to the builder
Wording of messages; colours in the Terminal output.
