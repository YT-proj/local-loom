#!/bin/zsh
# Double-click to start Local Loom. It opens in Google Chrome.
cd "$(dirname "$0")"
if ! command -v node >/dev/null; then echo "Node.js is required: https://nodejs.org"; read; exit 1; fi
if ! command -v ffmpeg >/dev/null; then echo "ffmpeg is required: brew install ffmpeg"; read; exit 1; fi
node server.js --open
