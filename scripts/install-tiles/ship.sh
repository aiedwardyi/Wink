#!/usr/bin/env bash
# ship.sh <lang> <theme> <out.mp4>: the shipped phone tile (src/assets/install-tiles/phone*.mp4), 1056x660, 60 fps, POINTER=path.
# Renders a lossless copy next to the output (<out>.mkv, kept for the first/last frame check; REUSE=1 encodes an existing one
# again), then encodes it with the tiles' x264 settings: CRF ${CRF:-30}, phone region -0.04 / monitor screen +0.06 QP (addroi),
# rc-lookahead 250, x264 settings banner (SEI) dropped. The 4 phone clips share the install-tiles folder's 2 MiB cap with the
# other tiles. Needs what review.sh needs.
set -euo pipefail
cd "$(dirname "$0")"
export HOLD="${HOLD:-60}" DIS=6 WAKE=5 PCBLUR=0.65 SCALE=1 POINTER="${POINTER:-path}"
if [ -z "${REUSE:-}" ] || [ ! -f "$3.mkv" ]; then
  python phone_tile.py "$1" "$2" - | ffmpeg -hide_banner -loglevel error -y -f rawvideo -pix_fmt rgb24 -s 1056x660 -framerate 60 -i - \
    -c:v libx264rgb -qp 0 -preset ultrafast "$3.mkv"
fi
VF="scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"
VF="$VF,addroi=x=64:y=30:w=306:h=595:qoffset=-0.04,addroi=x=583:y=143:w=446:h=257:qoffset=0.06"
ffmpeg -hide_banner -loglevel error -y -i "$3.mkv" -vf "$VF" -c:v libx264 -preset veryslow -crf "${CRF:-30}" -tune animation \
  -x264-params "keyint=600:merange=64:bframes=16:psy=0:rc-lookahead=250" -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
  -color_range tv -bsf:v filter_units=remove_types=6 -movflags +faststart -r 60 "$3"
