#!/bin/bash
# Batch process videos to 1080p 60fps
# Usage: bash batch_process.sh <source-dir> <output-dir> [--subtitle] [--translate]
#
# Examples:
#   bash batch_process.sh "E:\\src" "E:\\out"                        # video only
#   bash batch_process.sh "E:\\src" "E:\\out" --subtitle             # + Japanese SRT
#   bash batch_process.sh "E:\\src" "E:\\out" --subtitle --translate  # + Chinese SRT

SOURCE_DIR="${1}"
OUTPUT_DIR="${2}"
shift 2
EXTRA_FLAGS="$*"

if [ -z "$SOURCE_DIR" ] || [ -z "$OUTPUT_DIR" ]; then
  echo "Usage: bash batch_process.sh <source-dir> <output-dir> [--subtitle] [--translate]"
  exit 1
fi

mkdir -p "$OUTPUT_DIR"

SCRIPT_DIR=$(dirname "$(readlink -f "$0")")
cd "$SCRIPT_DIR/.."

shopt -s nullglob
videos=("$SOURCE_DIR"/*.mp4 "$SOURCE_DIR"/*.mkv "$SOURCE_DIR"/*.webm "$SOURCE_DIR"/*.avi)
shopt -u nullglob

total=${#videos[@]}
if [ "$total" -eq 0 ]; then
  echo "No video files found in $SOURCE_DIR"
  exit 1
fi

echo "============================================"
echo "  Batch Process: $total videos → 1080p 60fps"
echo "  Source: $SOURCE_DIR"
echo "  Output: $OUTPUT_DIR"
[ -n "$EXTRA_FLAGS" ] && echo "  Flags: $EXTRA_FLAGS"
echo "============================================"
echo ""

success=0
failed=0
start_time=$(date +%s)

for ((i=0; i<total; i++)); do
  video="${videos[$i]}"
  name="$(basename "$video")"
  idx=$((i + 1))

  echo "[$idx/$total] $name"

  # Check if already processed
  base="${name%.*}"
  already=$(ls "$OUTPUT_DIR"/"${base}"_* 2>/dev/null | head -1)
  if [ -n "$already" ]; then
    echo "  SKIP: already exists → $(basename "$already")"
    ((success++))
    continue
  fi

  # Detect resolution and fps with ffprobe
  info=$(ffprobe -v error -select_streams v:0 \
    -show_entries stream=width,height,r_frame_rate \
    -of csv=p=0 "$video" 2>/dev/null)
  width=$(echo "$info" | cut -d',' -f1)
  height=$(echo "$info" | cut -d',' -f2)
  fps_str=$(echo "$info" | cut -d',' -f3)
  fps=$(echo "$fps_str" | awk -F'/' '{if($2>0) printf "%.0f", $1/$2; else print 0}')

  if [ -z "$height" ] || [ "$height" = "N/A" ]; then
    echo "  SKIP: cannot detect resolution"
    ((failed++))
    continue
  fi

  # Select quality preset
  if [ "$height" -le 480 ]; then
    quality="1080p-to-4k"
  elif [ "$height" -le 720 ]; then
    quality="720p-to-1080p"
  else
    quality="1080p-to-4k"
  fi

  # Select fps preset
  if [ "$fps" -le 24 ]; then
    fps_preset="24-to-60"
  elif [ "$fps" -le 30 ]; then
    fps_preset="30-to-60"
  elif [ "$fps" -lt 60 ]; then
    fps_preset="30-to-60"
  else
    fps_preset="no-change"
  fi

  echo "  ${width}x${height} @ ${fps}fps → ${quality} ${fps_preset}"

  # Run
  if node cli.js "$video" "$OUTPUT_DIR" "$quality" "$fps_preset" $EXTRA_FLAGS; then
    echo "  OK: $name"
    ((success++))
  else
    echo "  FAIL: $name (exit code $?)"
    ((failed++))
  fi

  # Elapsed
  elapsed=$(($(date +%s) - start_time))
  printf "  Progress: %d/%d done, elapsed %dm%ds\n" $idx $total $((elapsed / 60)) $((elapsed % 60))
  echo ""
done

elapsed=$(($(date +%s) - start_time))
echo "============================================"
echo "  Batch complete: $success ok, $failed failed"
echo "  Total time: ${elapsed}s"
echo "============================================"
