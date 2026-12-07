# Local Loom

A lightweight screen recorder that runs entirely on your Mac. Record your screen with your camera in a bubble, then cut, zoom, highlight and export an MP4.

- **Private:** no account and no uploads. Recordings and exports stay in a folder on your Mac.
- **Quick:** press ⌥⇧L from any app to bring up the recorder.
- **Tidy:** remove pauses in one click, zoom into small text, move or resize your camera bubble, then export.
- **Captioned:** one click turns your speech into captions and suggests a title card and chapter cards, all on your Mac.

It is a small Node.js server with a Chrome interface and a menu bar app. ffmpeg does the video work. There are no npm packages to install.

## Install

New to this? Follow **[INSTALL.md](INSTALL.md)**, which walks through every step.

Short version, for people who already use Homebrew:

```sh
xcode-select --install                  # Apple's command line tools (skip if already installed)
brew install node ffmpeg
git clone https://github.com/YT-proj/local-loom.git ~/local-loom
cd ~/local-loom && zsh desktop/build.sh # builds and installs ~/Applications/Local Loom.app
open ~/Applications/"Local Loom.app"
```

Requirements: macOS 13 or later, Google Chrome, Node.js 20 or later, ffmpeg, Xcode Command Line Tools.

## Shortcuts

| Shortcut | What it does |
| --- | --- |
| ⌥⇧L | Bring up the recorder. Press again (or Enter) to start. While recording, finish |
| ⌥⇧P | Pause or resume while recording |

The menu bar icon turns red and shows the timer while recording. The menu also has New Recording, Open Library, Show Recordings in Finder, Open at Login and Quit.

## Recording

1. Press ⌥⇧L, or choose **New Recording** from the menu bar icon.
2. Choose **Screen + camera**, **Screen only** or **Camera only**, and pick your camera and microphone.
3. Start, then pick what to share in Chrome's picker. To record other apps, choose **Entire Screen**. Tick **Share audio** if Chrome offers it and you want the sound.
4. A 3 second countdown, then you are recording. Pause or finish from the page, the small floating controls window, the menu bar or the shortcuts. Discard from the page or the floating controls.

Your camera is recorded as its own track, so the bubble can be moved, resized, reshaped or hidden afterwards. Video is saved to disk every second while you record, so a crash loses at most a second; unfinished recordings show a **Recover** button in the library.

## Editing

| Action | How |
| --- | --- |
| Play or pause | Space, or click the preview |
| Select a range | Drag across an empty part of the timeline |
| Cut | Select a range, press X. Click a cut and press Delete to restore it |
| Zoom | Z adds a zoom at the playhead (or over the selection). Click the preview to aim it, scroll to change the amount |
| Highlight | H adds a highlight. Drag on the preview to draw the area to keep bright |
| Camera | C hides the bubble, F shows the camera full screen, for the selected range |
| Bubble | Drag it on the preview to move it, scroll over it to resize. Shape, mirror and border are in the side panel |
| Adjust timing | Drag blocks on the timeline, or drag their ends |
| Remove pauses | Finds quiet stretches and cuts them (all restorable) |
| Undo / redo | Cmd+Z / Shift+Cmd+Z |
| Timeline zoom | + and − buttons, or Cmd + scroll |

### Captions and chapters

Open the **Captions** or **Chapters** tab in the side panel.

- **Generate captions** transcribes your voice on this Mac (nothing is uploaded). Click any line to fix it: **Enter** splits a line at the cursor, **⌫** at the start joins it to the line above, and **Find / Replace all** fixes a misheard name everywhere. Drag the purple blocks on the timeline to retime them.
- **Suggest title and chapters** adds a title card and a card at each new topic (number, title and why it matters). Chapters start where the screen changes or you pause between topics; Apple Intelligence writes the wording. Every card can be edited, moved or deleted.
- **Remove filler words** (Captions tab) cuts every "um", "uh", "er" and "hmm" in one click. Each one becomes an ordinary cut on the timeline.
- **Cut by text** (Captions tab): select words and press **⌫** to cut them from the video; select cut words and press **⌫** again to bring them back. Click a word to jump to it.
- Captions and cards are burned into the export, and an `.srt` caption file is saved next to the MP4.

Needs macOS 26 or later. Without Apple Intelligence (or with it turned off), chapter titles fall back to the first words of each part.

Edits save automatically. Nothing is ever destroyed: the original recording is kept and edits are applied on export.

## Export

**Export MP4** renders H.264 + AAC at the original size, 1080p or 720p (and higher where the source allows). The export window has **Show in Finder** and **Play it** buttons.

## Where things live

- Recordings and exports: the `library/` folder inside this folder (menu bar: **Show Recordings in Finder**). Set `LOOM_LIBRARY` to store them elsewhere.
- The app: `~/Applications/Local Loom.app`. It remembers where this folder is, so if you move the folder, run `zsh desktop/build.sh` again.
- Log: `~/Library/Logs/Local Loom.log`.

## Updating

```sh
cd ~/local-loom && git pull && zsh desktop/build.sh
```

Your recordings are not touched by updates.

## Without the menu bar app

Run `npm start` in this folder (or double-click `start.command`). It opens http://localhost:4317 in Chrome. Press Ctrl+C in the terminal to stop it. Settings by environment variable: `PORT` (default 4317), `LOOM_LIBRARY`, `FFMPEG`, `FFPROBE`.

## Troubleshooting

See [INSTALL.md](INSTALL.md#troubleshooting).

## For developers

```
server.js              HTTP server (127.0.0.1 only): uploads, processing, export jobs, menu bar remote
lib/media.js           ffmpeg helpers: remux, thumbnails, waveform, pause detection
lib/export.js          Builds the ffmpeg filter graph for cuts, zooms, highlights, the camera and the text layer
lib/ai.js              Runs bin/loom-ai for on-device transcription and chapter wording
public/js/captions.js  Caption grouping, chapter planning, SRT (shared with the server)
public/js/text.js      Draws captions and cards, for the preview and the export text layer
public/js/effects.js   Shared maths so the preview matches the export frame for frame
public/js/*.js         Library, recorder, editor, timeline and preview UI
desktop/LocalLoom.swift  Menu bar app: starts the server, global shortcuts, recording timer
desktop/LoomAI.swift   loom-ai helper: Apple SpeechTranscriber + Foundation Models (macOS 26+)
desktop/build.sh       Compiles and installs the menu bar app and bin/loom-ai
test/                  npm test: builds synthetic recordings, exports with every effect, checks the result
```
