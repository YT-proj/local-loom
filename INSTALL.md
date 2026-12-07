# Installing Local Loom

Step by step, for anyone. You will paste a few commands into Terminal. Each step says what it does.

## Before you start

- A Mac on macOS 13 (Ventura) or later. Check under Apple menu > About This Mac. It has been built and used on Apple silicon; Intel Macs have not been tested.
- Google Chrome installed.

You do not need a GitHub account.

To open Terminal: press Cmd+Space, type `Terminal`, press Return. Paste each command below and press Return.

## 1. Apple's command line tools

These include the compiler that builds the menu bar app, and git.

```sh
xcode-select --install
```

Click **Install** in the window that appears. If Terminal says they are already installed, carry on.

## 2. Homebrew

Homebrew installs the other tools. Skip this step if `brew --version` already works.

Paste the install command from https://brew.sh:

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

When it finishes, it prints **Next steps** with two or three commands. Run those too, then open a new Terminal window.

## 3. Node.js and ffmpeg

```sh
brew install node ffmpeg
```

Node.js runs Local Loom and ffmpeg does the video work.

## 4. Download Local Loom

```sh
git clone https://github.com/YT-proj/local-loom.git ~/local-loom
```

This puts it in a `local-loom` folder in your home folder. Keep it there: the app runs from this folder and your recordings are saved inside it.

## 5. Build and install the menu bar app

```sh
cd ~/local-loom && zsh desktop/build.sh
```

It ends with `Installed to ~/Applications/Local Loom.app`.

## 6. Start it

```sh
open ~/Applications/"Local Loom.app"
```

A record icon appears in the menu bar at the top right of your screen. Click it and tick **Open at Login** if you want it there every time you start your Mac.

## 7. Your first recording: permissions

macOS asks for a few permissions the first time. Allow each one.

1. Press **⌥⇧L** (Option + Shift + L). Chrome opens the recorder.
2. macOS asks whether Local Loom may control Google Chrome. Click **Allow**, so the shortcut can bring the recorder to the front.
3. Chrome asks to use your camera and microphone. Click **Allow**.
4. Start a recording. The first time you share your screen, macOS asks to let Chrome record it. Turn Chrome on in System Settings > Privacy & Security > Screen Recording (called Screen & System Audio Recording on newer macOS), then quit Chrome (Cmd+Q) and open it again.

You are set. The [README](README.md) covers recording, editing and exporting.

## Updating

```sh
cd ~/local-loom && git pull && zsh desktop/build.sh
```

Updates never touch your recordings.

## Uninstalling

1. Click the menu bar icon and untick **Open at Login** if it is ticked.
2. Choose **Quit Local Loom**.
3. Delete `Local Loom.app` from the Applications folder in your home folder.
4. Delete the `~/local-loom` folder. Your recordings are in its `library` folder, so move them out first if you want to keep them.
5. Optionally delete the log, `~/Library/Logs/Local Loom.log`.

## Troubleshooting

**An alert says Local Loom could not start, or the menu shows "Server not running"**
The app looks for Node.js and ffmpeg in `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. Install them with Homebrew (step 3). A Node.js installed with nvm or a similar version manager is not found. The log at `~/Library/Logs/Local Loom.log` shows the exact error.

**The menu shows "Shortcuts unavailable (in use by another app)"**
Another app already uses ⌥⇧L or ⌥⇧P. Use the menu bar icon instead, or quit the other app and reopen Local Loom.

**Chrome's picker shows no screens, or the recording is black**
Chrome does not have screen recording permission yet. See step 7.4, and remember to quit and reopen Chrome.

**The shortcut opens Chrome but the recorder does not come to the front**
Allow Local Loom in System Settings > Privacy & Security > Automation, under Google Chrome.

**No camera or microphone**
Check System Settings > Privacy & Security > Camera and Microphone for Google Chrome, and that Chrome allows them for `localhost:4317` (click the icon to the left of the address).

**`brew: command not found` after installing Homebrew**
Run the **Next steps** commands Homebrew printed, then open a new Terminal window.

**`git clone` says the destination already exists**
You have downloaded it before. Update it instead (see Updating).

**You moved the `local-loom` folder**
Run `zsh desktop/build.sh` again from its new place, so the app knows where it is.
