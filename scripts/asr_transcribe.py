"""
ASR transcription using FunASR SenseVoiceSmall (GPU, local model).
Usage: python asr_transcribe.py <audio.wav> <output.srt> [language]
Language: zh, ja, ko, en, auto (default)

Pipeline: VAD → per-segment ASR → per-segment punctuation → SRT.
Each VAD segment gets its own SRT entry with precise timestamps.
"""
import sys
import os
import re
import time
import numpy as np
import soundfile as sf
from pathlib import Path

os.environ["HTTP_PROXY"] = "http://127.0.0.1:8762"
os.environ["HTTPS_PROXY"] = "http://127.0.0.1:8762"
os.environ["SSL_CERT_FILE"] = "D:/.zcode/v2/acp-traffic-proxy/root-ca-cert.pem"
os.environ["REQUESTS_CA_BUNDLE"] = "D:/.zcode/v2/acp-traffic-proxy/root-ca-cert.pem"
os.environ["NO_PROXY"] = "localhost,127.0.0.1,::1"

HOME = os.path.expanduser("~")
CACHE = os.path.join(HOME, ".cache", "modelscope", "hub", "models", "iic")
MODEL_DIR = os.path.join(CACHE, "SenseVoiceSmall")
VAD_DIR = os.path.join(CACHE, "speech_fsmn_vad_zh-cn-16k-common-pytorch")
PUNC_DIR = os.path.join(CACHE, "punc_ct-transformer_cn-en-common-vocab471067-large")

from funasr import AutoModel

# Regex to strip SenseVoice tag tokens, with or without spaces inserted by punc model.
_TAG_RE = re.compile(
    r"<\s*\|\s*(?:zh|ja|en|ko|yue|nospeech|EMO_UNKNOWN|EMO_HAPPY|"
    r"EMO_ANGRY|EMO_SAD|BGM|withitn|speech|SURPRISED|HAPPY|"
    r"BREATHE|Breath|Buoy|Sneeze|"
    r"S\s*pe\s*ech|S\s*UR\s*PR\s*IS\s*ED|B\s*rea\s*t\s*h\s*e"
    r")\s*\|[^>]*>",
    re.IGNORECASE,
)
_PUNC_MULTI = re.compile(r"[,，。！？、.!?]{2,}")
_PUNC_ONLY = re.compile(r"^[,，。！？、.!?\s]+$")


def format_ts(seconds: float) -> str:
    ms = int((seconds % 1) * 1000)
    s = int(seconds) % 60
    m = (int(seconds) // 60) % 60
    h = int(seconds) // 3600
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def clean_tags(text: str) -> str:
    """Remove SenseVoice tag tokens, including ones mangled by punctuation model."""
    return _TAG_RE.sub("", text).strip()


def clean_punc(text: str) -> str:
    """Collapse repeated punctuation and trim punctuation-only junk."""
    text = _PUNC_MULTI.sub(lambda m: m.group()[0], text)
    text = _PUNC_ONLY.sub("", text)
    return text.strip()


def transcribe(audio_path: str, output_srt: str, language: str = "auto"):
    print(f"Loading audio: {audio_path}", flush=True)
    audio, sr = sf.read(audio_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    print(f"  Duration: {len(audio) / sr:.1f}s  SR: {sr}  Samples: {len(audio)}", flush=True)

    # ── Phase 1: VAD ──
    print(f"Loading VAD from {VAD_DIR} ...", flush=True)
    t0 = time.time()
    vad = AutoModel(model=VAD_DIR, trust_remote_code=True, device="cuda:0", disable_update=True)
    print(f"  VAD ready in {time.time() - t0:.1f}s", flush=True)

    print("Running VAD ...", flush=True)
    t1 = time.time()
    vad_res = vad.generate(input=audio_path)
    segments = vad_res[0]["value"]  # [[start_ms, end_ms], ...]
    print(f"  Done in {time.time() - t1:.1f}s  → {len(segments)} segments", flush=True)

    if not segments:
        print("ERROR: VAD found no speech segments", flush=True)
        sys.exit(1)

    # ── Phase 2: ASR (SenseVoiceSmall, no VAD, batch all segments) ──
    print(f"Loading SenseVoiceSmall from {MODEL_DIR} ...", flush=True)
    t0 = time.time()
    asr = AutoModel(
        model=MODEL_DIR, trust_remote_code=True,
        device="cuda:0", disable_update=True,
    )
    print(f"  ASR ready in {time.time() - t0:.1f}s", flush=True)

    # Build list of audio slices (numpy arrays)
    audio_slices = []
    for start_ms, end_ms in segments:
        s_idx = int(start_ms / 1000 * sr)
        e_idx = int(end_ms / 1000 * sr)
        s_idx = max(0, s_idx)
        e_idx = min(len(audio), e_idx)
        audio_slices.append(audio[s_idx:e_idx].astype(np.float32))

    print(f"Transcribing {len(audio_slices)} segments  language={language} ...", flush=True)
    t1 = time.time()
    asr_res = asr.generate(input=audio_slices, language=language, use_itn=True, batch_size_s=300)
    elapsed = time.time() - t1
    print(f"  ASR done in {elapsed:.1f}s", flush=True)

    # ── Phase 3: Punctuation (per segment, fast for short texts) ──
    print(f"Loading PUNC from {PUNC_DIR} ...", flush=True)
    t0 = time.time()
    punc = AutoModel(model=PUNC_DIR, trust_remote_code=True, device="cuda:0", disable_update=True)
    print(f"  PUNC ready in {time.time() - t0:.1f}s", flush=True)

    print("Applying punctuation ...", flush=True)
    t1 = time.time()
    texts = []
    for r in asr_res:
        text = r.get("text", "").strip()
        text = clean_tags(text)  # clean BEFORE punctuation to avoid tag fragmentation
        texts.append(text)

    # Batch punctuation: pass all texts as a list
    punc_res = punc.generate(input=texts)
    elapsed = time.time() - t1
    print(f"  PUNC done in {elapsed:.1f}s", flush=True)

    # ── Phase 4: Build SRT ──
    min_dur_ms = 500   # skip segments shorter than 0.5s (fillers, breaths)
    min_chars = 4       # skip segments with fewer than 4 chars total

    entries = []
    idx = 1
    for seg, pr in zip(segments, punc_res):
        dur_ms = seg[1] - seg[0]
        text = pr.get("text", "").strip()

        # Clean any remaining tag fragments + punctuation artifacts
        text = clean_tags(text)
        text = clean_punc(text)

        if not text or len(text) < min_chars or dur_ms < min_dur_ms:
            continue

        start_sec = seg[0] / 1000.0
        end_sec = seg[1] / 1000.0

        entries.append(f"{idx}\n{format_ts(start_sec)} --> {format_ts(end_sec)}\n{text}\n")
        idx += 1

    if not entries:
        print("ERROR: no non-empty segments after transcription", flush=True)
        sys.exit(1)

    with open(output_srt, "w", encoding="utf-8") as f:
        f.write("\n".join(entries))

    print(f"Written: {output_srt}  ({idx - 1} subtitles)", flush=True)
    return output_srt


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python asr_transcribe.py <audio.wav> <output.srt> [language]")
        sys.exit(1)
    transcribe(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "auto")
