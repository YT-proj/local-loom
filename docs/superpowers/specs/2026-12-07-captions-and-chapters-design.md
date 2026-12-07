# Captions, title card and chapter cards

## Why
Local Loom videos are explainers for colleagues. Captions make them watchable without sound; a title card and chapter cards (number, title, short "why" line) tell viewers what each part is and why it matters. Everything must stay on the Mac and work without Claude Code.

## Goals
- One click turns speech into captions on a Captions track. Captions are easy to fix: a list in the side panel (click a line to jump, type to fix, Enter splits, Backspace at the start joins, find and replace), plus draggable blocks on the timeline. Undo covers all of it.
- One click suggests a title card and chapter cards from the captions and screen changes. Every suggestion is editable.
- Preview and export match: both are drawn by the same canvas code.
- Export also writes an `.srt` file next to the MP4 (times adjusted for cuts).

## Non-goals
- Cloud services of any kind. Caption styling beyond show/hide and size. Animated text beyond short fades.

## Approaches considered
1. **Helper command-line program (chosen).** `desktop/LoomAI.swift` compiles to `bin/loom-ai` and uses Apple's on-device SpeechTranscriber and Foundation Models (macOS 26+). The server runs it like ffmpeg. A spike confirmed it works as a plain CLI with no Xcode, no permission prompt, and word-level timings.
2. Built into the menu bar app: captions would break when the app isn't running.
3. Chrome speech recognition: sends audio to Google. Rejected.

## Design
- **Helper (`bin/loom-ai`):** `status`, `transcribe <wav> [locale]` → words with times, `write` (JSON on stdin: sections of text) → title, subtitle, and a title and "why" per section. Uses DynamicGenerationSchema (the `@Generable` macro needs Xcode). `build.sh` builds it when the SDK allows, and skips it with a note otherwise.
- **Fallback:** without the helper's AI writer (no Apple Intelligence), wording comes from rules (first words of each section). Without the transcriber (macOS < 26), the Captions button explains the requirement.
- **Chapters:** rules choose where chapters start (scene changes from ffmpeg `scdet` plus long pauses between captions, at least ~20 s apart); the on-device model only writes the wording, one short request per section so it fits the model's small context.
- **Data (`edits`):** `captions: [{id,start,end,text}]`, `cards: [{id,start,end,kind:'title'|'chapter',title,sub}]`, `captionStyle: {show, size}`. Times are source times, so cuts apply automatically.
- **Drawing:** `public/js/text.js` draws captions (bottom centre, dark box), the title card (full-frame dimmed, centred) and chapter cards (top left: number, bold title, why line) with 0.25 s fades.
- **Export:** ffmpeg here has no text filters, so the browser renders the text layer as transparent PNG states on the 1/30 s frame grid, uploads them, and the server joins them with the concat demuxer into one transparent stream overlaid after the camera and before cuts.
- **UI:** side panel gains tabs: Edit / Captions / Chapters. Timeline gains Captions and Cards tracks. Toolbar gains Captions and Chapters buttons.

## Left to the builder
Exact caption grouping limits (~42 characters, split on pauses and sentence ends), scene threshold, styling details.
