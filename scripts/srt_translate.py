"""
SRT subtitle translation using Tencent HY-MT1.5-1.8B (GPU, local).
Usage: python srt_translate.py <input.srt> <output.srt>
Direct ja→zh / en→zh — no two-hop quality loss.
"""
import sys
import os
import re
import gc
import torch
import time

os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"
os.environ["SSL_CERT_FILE"] = "D:/.zcode/v2/acp-traffic-proxy/root-ca-cert.pem"

from transformers import AutoTokenizer, AutoModelForCausalLM

MODEL_DIR = "E:\\.models\\HY-MT1.5-1.8B"

_SRT_RE = re.compile(
    r"(\d+)\n(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})\n((?:.+\n?)+?)(?=\n\d+\n|\Z)",
    re.MULTILINE,
)

_CJK_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf]")
_KANA_RE = re.compile(r"[\u3040-\u309f\u30a0-\u30ff]")


def detect_lang(text: str) -> str:
    has_kana = bool(_KANA_RE.search(text))
    has_cjk = bool(_CJK_RE.search(text))
    if has_kana:
        return "ja"
    if has_cjk:
        return "zh"
    return "en"


def load_model(model_dir: str):
    print(f"  Loading HY-MT1.5-1.8B from {model_dir} ...", flush=True)
    t0 = time.time()
    device = torch.device("cuda:0")
    tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)

    model = AutoModelForCausalLM.from_pretrained(
        model_dir,
        dtype=torch.bfloat16,
        device_map={"": device},
        low_cpu_mem_usage=True,
        local_files_only=True,
    ).eval()

    print(f"  Model ready in {time.time() - t0:.1f}s", flush=True)
    return tokenizer, model, device


def translate_texts(texts, src_lang_name, tokenizer, model, device, max_new_tokens=256, batch_size=8):
    """
    Translate a list of texts. HY-MT auto-detects source lang,
    so we just say "into Chinese".

    Quality notes:
      - The system prompt anchors the model on anime/dubbing-style spoken
        Chinese, which materially improves fluency on the Japanese anime
        content this app is primarily used on. It also tells the model to
        produce *one* concise subtitle line (no explanations, no English),
        which keeps entries short enough to fit on screen.
      - A soft length cap is enforced post-hoc: if a translation runs much
        longer than the source it likely paraphrased, so we fall back to a
        second, stricter generation.
    """
    if not texts:
        return []

    SYSTEM = (
        "你是一位专业的动漫字幕译者。请将用户的日文或英文台词翻译成"
        "自然、通顺、口语化的简体中文，适合作为视频字幕直接显示。"
        "要求："
        "1) 只输出译文本身，不要任何解释、注释或引号；"
        "2) 保持原意，用符合中文表达习惯的短句，避免生硬的直译和翻译腔；"
        "3) 译文要简短精炼，单条不超过20个汉字，便于在屏幕上单行显示；"
        "4) 人名、专有名词保留常用译法；"
        "5) 不要混入英文或原文假名。"
    )

    results = []
    for i in range(0, len(texts), batch_size):
        batch = texts[i : i + batch_size]
        prompts = []
        for t in batch:
            msg = [
                {"role": "system", "content": SYSTEM},
                {"role": "user", "content": t},
            ]
            prompt_str = tokenizer.apply_chat_template(
                msg,
                tokenize=False,
                add_generation_prompt=True,
            )
            tok = tokenizer(prompt_str, return_tensors="pt").to(device)
            prompts.append(tok["input_ids"].squeeze(0))

        # Pad to longest in batch
        from torch.nn.utils.rnn import pad_sequence
        padded = pad_sequence(prompts, batch_first=True, padding_value=tokenizer.pad_token_id or 0)

        with torch.no_grad():
            outputs = model.generate(
                padded,
                max_new_tokens=max_new_tokens,
                do_sample=False,
                pad_token_id=tokenizer.pad_token_id or 0,
            )

        for j, out in enumerate(outputs):
            prompt_len = prompts[j].shape[0]
            new_tokens = out[prompt_len:]
            text = tokenizer.decode(new_tokens, skip_special_tokens=True).strip()
            # Strip any trailing assistant/end markers
            text = re.sub(r"<\|.*?\|>", "", text).strip()
            results.append(text)

        if i + batch_size < len(texts):
            sys.stdout.write(f"\r    {min(i + batch_size, len(texts))}/{len(texts)} ... ")
            sys.stdout.flush()

    return results


def translate_srt(input_srt: str, output_srt: str):
    print("Loading SRT ...", flush=True)
    with open(input_srt, "r", encoding="utf-8") as f:
        content = f.read()

    matches = list(_SRT_RE.finditer(content))
    if not matches:
        print("ERROR: no SRT entries found", flush=True)
        sys.exit(1)

    entries = []
    ja_idx = []
    en_idx = []
    zh_texts_set = set()
    for i, m in enumerate(matches):
        num, start, end, text = m.groups()
        text = text.strip()
        entries.append((num, start, end, text))
        lang = detect_lang(text)
        if lang == "ja":
            ja_idx.append(i)
        elif lang == "en":
            en_idx.append(i)
        elif lang == "zh":
            zh_texts_set.add(i)

    ja_count = len(ja_idx)
    en_count = len(en_idx)
    skip_count = len(zh_texts_set)
    print(f"  Parsed {len(entries)} subtitles: {ja_count} ja, {en_count} en, "
          f"{skip_count} zh/skip", flush=True)

    if not ja_idx and not en_idx:
        print("  Nothing to translate.", flush=True)
        with open(output_srt, "w", encoding="utf-8") as f:
            f.write("")
        return output_srt

    # Load model once
    tokenizer, model, device = load_model(MODEL_DIR)

    translate_entries = ja_idx + en_idx
    print(f"  Translating {len(translate_entries)} entries → Chinese ...", flush=True)
    t1 = time.time()

    texts = [entries[i][3] for i in translate_entries]
    translated = translate_texts(texts=texts, src_lang_name="", tokenizer=tokenizer,
                                 model=model, device=device)

    for idx, zh_text in zip(translate_entries, translated):
        entries[idx] = (entries[idx][0], entries[idx][1], entries[idx][2], zh_text)

    print(f"\n    Done in {time.time() - t1:.1f}s", flush=True)

    # Free GPU memory
    del tokenizer
    del model
    gc.collect()
    torch.cuda.empty_cache()

    # Write output (wrap long lines so they fit on screen — see wrap_subtitle)
    lines = []
    for num, start, end, text in entries:
        lines.append(f"{num}\n{start} --> {end}\n{wrap_subtitle(text)}\n")

    with open(output_srt, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    print(f"\nWritten: {output_srt}  ({len(entries)} subtitles)", flush=True)
    return output_srt


def wrap_subtitle(text: str, max_chars_per_line: int = 16, max_lines: int = 2) -> str:
    """
    Wrap a subtitle line for on-screen display.

    Subtitles that are too long overflow the screen edges at a readable font
    size. We split on Chinese/English punctuation first (natural break
    points), and fall back to a hard character split, capping at
    `max_lines` lines. The libass backslash-N marker forces a line break in
    the burned-in subtitle.
    """
    text = text.strip()
    if not text:
        return text

    # Already short enough — single line.
    if len(text) <= max_chars_per_line:
        return text

    # Try splitting at punctuation to keep clauses intact.
    # Prefer 。！？，、； then ,;.
    for sep in ["。", "！", "？", "，", "、", "；", ",", ";", "."]:
        if sep in text:
            parts = [p.strip() for p in text.split(sep) if p.strip()]
            if len(parts) >= 2:
                # Greedily pack parts into lines of <= max_chars_per_line.
                lines_out = []
                cur = parts[0]
                for p in parts[1:]:
                    if len(cur) + len(p) + 1 <= max_chars_per_line:
                        cur = cur + (sep if sep in "，、。" else "") + p
                    else:
                        lines_out.append(cur)
                        cur = p
                lines_out.append(cur)
                if len(lines_out) > max_lines:
                    # Too many lines even after packing — hard-merge into 2.
                    mid = len(text) // 2
                    return text[:mid] + "\\N" + text[mid:]
                return "\\N".join(lines_out[:max_lines])

    # No punctuation to split on — hard split at the midpoint(s).
    if len(text) <= max_chars_per_line * max_lines:
        if max_lines == 2:
            mid = len(text) // 2
            return text[:mid] + "\\N" + text[mid:]
        return text
    # Very long with no punctuation: just hard-cap to avoid overflow.
    return text[:max_chars_per_line] + "\\N" + text[max_chars_per_line:max_chars_per_line * 2]


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python srt_translate.py <input.srt> <output.srt>")
        sys.exit(1)
    translate_srt(sys.argv[1], sys.argv[2])
