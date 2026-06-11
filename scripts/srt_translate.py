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
    Translate a list of texts. HY-MT1.5 auto-detects source lang,
    so we just say "into Chinese".
    """
    if not texts:
        return []

    results = []
    for i in range(0, len(texts), batch_size):
        batch = texts[i : i + batch_size]
        prompts = []
        for t in batch:
            msg = [
                {"role": "system", "content": "You are a professional translator. Translate the user's input into Chinese directly, without any additional explanation or notes."},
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

    # Write output
    lines = []
    for num, start, end, text in entries:
        lines.append(f"{num}\n{start} --> {end}\n{text}\n")

    with open(output_srt, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    print(f"\nWritten: {output_srt}  ({len(entries)} subtitles)", flush=True)
    return output_srt


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python srt_translate.py <input.srt> <output.srt>")
        sys.exit(1)
    translate_srt(sys.argv[1], sys.argv[2])
