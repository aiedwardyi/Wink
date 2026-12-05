#!/usr/bin/env bash
# review.sh <none|path> <out.mp4> [lang] [theme]: the phone install tile at 2x for review (2112x1320, 60 fps, CRF 17, bt709).
# POINTER=path is the shipped look (ship.sh); none leaves the wire out. Needs TILE_CAP (see phone_tile.py), python 3 with numpy,
# pillow and opencv, and ffmpeg. A 2x render is heavy: run it through the card kit's heavy.mjs.
set -euo pipefail
cd "$(dirname "$0")"
export HOLD="${HOLD:-60}" DIS=6 WAKE=5 PCBLUR=0.65 SCALE=2 POINTER="$1"
python phone_tile.py "${3:-en}" "${4:-dark}" - | ffmpeg -hide_banner -loglevel error -y -f rawvideo -pix_fmt rgb24 -s 2112x1320 -framerate 60 -i - \
  -vf "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p" -c:v libx264 -preset slow -crf 17 \
  -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv -movflags +faststart "$2"
