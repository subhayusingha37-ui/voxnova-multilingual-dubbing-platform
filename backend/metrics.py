# backend/metrics.py
# Quality numbers for the QA dashboard. Pure Python, no extra downloads.
#
#   WER        word error rate of a transcript against a reference subtitle file
#   BLEU       n-gram precision with brevity penalty (0-100)
#   chrF       character n-gram F-score, kinder to Indian languages (0-100)
#   drift      how far human edits moved text and timing from the AI baseline
#   SRT        a small reader for reference .srt files
#
# COMET is optional: when the `unbabel-comet` package is installed, comet_score()
# uses it. It needs PyTorch and a large model download, so it is never required.

import math
import re
from collections import Counter


# ---------- Text helpers ----------

def tokenize(text, lang=None):
    """Lowercase tokens. Japanese / CJK text is split per character."""
    text = (text or "").strip().lower()
    if not text:
        return []
    if lang == "ja" or any("\u3040" <= ch <= "\u30ff" or "\u4e00" <= ch <= "\u9fff" for ch in text):
        return [ch for ch in text if ch.isalnum()]
    tokens = []
    current = []
    for ch in text:
        if ch.isalnum() or ch in "'\u2019":
            current.append(ch)
        elif current:
            tokens.append("".join(current))
            current = []
    if current:
        tokens.append("".join(current))
    return tokens


def edit_distance(a, b):
    """Levenshtein distance between two token lists."""
    if len(a) < len(b):
        a, b = b, a
    previous = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        current = [i]
        for j, y in enumerate(b, 1):
            current.append(min(
                previous[j] + 1,          # delete
                current[j - 1] + 1,       # insert
                previous[j - 1] + (x != y)  # substitute
            ))
        previous = current
    return previous[-1]


# ---------- Scores ----------

def wer(reference, hypothesis):
    """Word error rate as a fraction (0.12 = 12% of reference words wrong)."""
    ref = reference if isinstance(reference, list) else tokenize(reference)
    hyp = hypothesis if isinstance(hypothesis, list) else tokenize(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    return edit_distance(ref, hyp) / len(ref)


def _ngram_counts(tokens, n):
    return Counter(tuple(tokens[i:i + n]) for i in range(len(tokens) - n + 1))


def corpus_bleu(refs, hyps, max_n=4):
    """BLEU (0-100). refs and hyps are lists of token lists, one per sentence."""
    if not refs or len(refs) != len(hyps):
        return 0.0
    matches = [0] * (max_n + 1)
    totals = [0] * (max_n + 1)
    hyp_len = 0
    ref_len = 0
    for ref, hyp in zip(refs, hyps):
        hyp_len += len(hyp)
        ref_len += len(ref)
        for n in range(1, max_n + 1):
            rc = _ngram_counts(ref, n)
            hc = _ngram_counts(hyp, n)
            totals[n] += max(0, len(hyp) - n + 1)
            matches[n] += sum(min(count, rc[gram]) for gram, count in hc.items())
    if hyp_len == 0 or ref_len == 0:
        return 0.0

    log_sum = 0.0
    used = 0
    for n in range(1, max_n + 1):
        if totals[n] == 0:
            continue
        if matches[n] == 0:
            precision = 0.5 / (totals[n] + 1.0)   # tiny floor so one missing n-gram does not zero the score
        else:
            precision = matches[n] / totals[n]
        log_sum += math.log(precision)
        used += 1
    if not used:
        return 0.0
    brevity = 1.0 if hyp_len > ref_len else math.exp(1.0 - ref_len / max(1, hyp_len))
    return round(100.0 * brevity * math.exp(log_sum / used), 1)


def bleu_texts(reference_text, hypothesis_text, lang=None):
    """BLEU for two plain texts (one sentence pair)."""
    return corpus_bleu([tokenize(reference_text, lang)], [tokenize(hypothesis_text, lang)])


def chrf_score(reference, hypothesis, max_n=6, beta=2.0):
    """chrF (0-100) over character n-grams 1..max_n of normalised text."""
    ref = " ".join(tokenize(reference))
    hyp = " ".join(tokenize(hypothesis))
    if not ref and not hyp:
        return 100.0
    if not ref or not hyp:
        return 0.0
    scores = []
    for n in range(1, max_n + 1):
        if len(ref) < n and len(hyp) < n:
            continue
        rc = Counter(ref[i:i + n] for i in range(len(ref) - n + 1))
        hc = Counter(hyp[i:i + n] for i in range(len(hyp) - n + 1))
        total_r = sum(rc.values())
        total_h = sum(hc.values())
        if total_r == 0 and total_h == 0:
            continue
        matched = sum(min(count, hc[gram]) for gram, count in rc.items())
        precision = matched / total_h if total_h else 0.0
        recall = matched / total_r if total_r else 0.0
        if precision + recall == 0:
            scores.append(0.0)
        else:
            scores.append((1 + beta * beta) * precision * recall / (beta * beta * precision + recall))
    return round(100.0 * sum(scores) / len(scores), 1) if scores else 0.0


def comet_score(source, hypothesis, reference):
    """Optional COMET score. Returns None unless `unbabel-comet` is installed."""
    try:
        from comet import download_model, load_from_checkpoint  # type: ignore
    except Exception:
        return None
    try:
        model = load_from_checkpoint(download_model("Unbabel/wmt22-comet-da"))
        result = model.predict([{"src": source, "mt": hypothesis, "ref": reference}], batch_size=1, gpus=0)
        return round(float(result.scores[0]) * 100, 1)
    except Exception:
        return None


def comet_available():
    try:
        import comet  # type: ignore  # noqa: F401
        return True
    except Exception:
        return False


# ---------- Reference subtitles ----------

def parse_srt(text):
    """Reads an .srt file into [{start, end, text}], sorted by start time."""
    text = (text or "").replace("\ufeff", "").replace("\r\n", "\n").replace("\r", "\n")
    cues = []
    for block in re.split(r"\n\s*\n", text.strip()):
        rows = [row.strip() for row in block.split("\n") if row.strip()]
        if not rows:
            continue
        timing_index = next((i for i, row in enumerate(rows) if "-->" in row), None)
        if timing_index is None:
            continue
        match = re.match(
            r"(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*-->\s*"
            r"(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})",
            rows[timing_index]
        )
        if not match:
            continue
        g = [int(x) for x in match.groups()]
        start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000.0
        end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000.0
        content = " ".join(re.sub(r"<[^>]+>", "", row) for row in rows[timing_index + 1:]).strip()
        if content:
            cues.append({"start": start, "end": max(start, end), "text": content})
    cues.sort(key=lambda cue: cue["start"])
    return cues


def align_timing(reference_cues, hypothesis_lines):
    """Average and worst start/end offset between reference cues and lines, in ms."""
    count = min(len(reference_cues), len(hypothesis_lines))
    if count == 0:
        return {"compared": 0, "start_offset_ms": 0, "end_offset_ms": 0, "max_offset_ms": 0, "overlap": 0.0}
    starts, ends, overlaps = [], [], []
    for cue, line in zip(reference_cues[:count], hypothesis_lines[:count]):
        starts.append(abs(line["start"] - cue["start"]) * 1000.0)
        ends.append(abs(line["end"] - cue["end"]) * 1000.0)
        span = max(0.05, min(line["end"], cue["end"]) - max(line["start"], cue["start"]))
        union = max(0.05, max(line["end"], cue["end"]) - min(line["start"], cue["start"]))
        overlaps.append(span / union)
    return {
        "compared": count,
        "start_offset_ms": round(sum(starts) / count),
        "end_offset_ms": round(sum(ends) / count),
        "max_offset_ms": round(max(max(starts), max(ends))),
        "overlap": round(sum(overlaps) / count, 3),
    }


def evaluate_reference(cues, lines, lang=None, source_lines=None):
    """WER / BLEU / chrF / timing of the project's lines against reference cues."""
    ordered = sorted(lines, key=lambda line: line["start"])
    ref_texts = [cue["text"] for cue in cues]
    hyp_texts = [(line.get("translated_text") or "").strip() for line in ordered]

    ref_flat = [token for text in ref_texts for token in tokenize(text, lang)]
    hyp_flat = [token for text in hyp_texts for token in tokenize(text, lang)]
    if len(ref_texts) == len(hyp_texts) and len(ref_texts) > 0:
        ref_pairs = [tokenize(text, lang) for text in ref_texts]
        hyp_pairs = [tokenize(text, lang) for text in hyp_texts]
    else:
        ref_pairs = [ref_flat]
        hyp_pairs = [hyp_flat]

    exact = sum(1 for cue, text in zip(cues, hyp_texts)
                if " ".join(tokenize(cue["text"], lang)) == " ".join(tokenize(text, lang)))
    result = {
        "cues": len(cues),
        "lines": len(ordered),
        "wer": round(wer(ref_flat, hyp_flat), 4),
        "bleu": corpus_bleu(ref_pairs, hyp_pairs),
        "chrf": chrf_score(" ".join(ref_flat), " ".join(hyp_flat)),
        "exact_lines": exact,
        "timing": align_timing(cues, ordered),
        "comet": None,
    }
    if source_lines:
        src = " ".join(" ".join(tokenize(line.get("original_text"), None)) for line in ordered)
        result["comet"] = comet_score(src, " ".join(hyp_flat), " ".join(ref_flat))
    return result


# ---------- Edit drift against the AI baseline ----------

def line_drift(baseline_lines, current_lines, lang=None):
    """How far the current lines moved from the AI baseline (text and timing)."""
    baseline = {line["id"]: line for line in (baseline_lines or [])}
    if not baseline:
        return None
    changed = 0
    similarities = []
    start_drift = []
    end_drift = []
    for line in current_lines:
        base = baseline.get(line["id"])
        if not base:
            continue
        start_drift.append(abs(line["start"] - base["start"]) * 1000.0)
        end_drift.append(abs(line["end"] - base["end"]) * 1000.0)
        before = (base.get("translated_text") or "").strip()
        after = (line.get("translated_text") or "").strip()
        if before != after:
            changed += 1
            similarities.append(bleu_texts(before, after, lang) / 100.0)

    def mean(values):
        return sum(values) / len(values) if values else 0.0

    return {
        "lines": len(current_lines),
        "changed_lines": changed,
        "edit_similarity": round(100.0 * mean(similarities), 1) if similarities else 100.0,
        "start_drift_ms": round(mean(start_drift)),
        "max_start_drift_ms": round(max(start_drift)) if start_drift else 0,
        "end_drift_ms": round(mean(end_drift)),
        "max_end_drift_ms": round(max(end_drift)) if end_drift else 0,
    }
