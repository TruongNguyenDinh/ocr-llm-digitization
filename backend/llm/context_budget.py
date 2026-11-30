"""Keep every LLM request inside a fixed context window, whatever the document length.

Measured on qwen3:8b with Vietnamese administrative text: about 3.4 UTF-8 bytes per token
(3.1 on the densest page). Budgets below assume 2.5 bytes per token to leave a safety margin.
"""
from __future__ import annotations

import re
from typing import Sequence

# One context window for every generation call. Measured on qwen3:8b Q4_K_M, 8 GB VRAM:
#   num_ctx  8192 -> 6.2 GB, 100% on GPU, ~71 tokens/s
#   num_ctx 16384 -> 7.8 GB,  78% on GPU, ~27 tokens/s
#   num_ctx 32768 -> 10.4 GB, 59% on GPU, ~15 tokens/s
# Ollama also reloads the model (2.5-4.5 s) whenever num_ctx changes between calls, so
# every call uses the same value and every prompt budget below is sized to fit in it.
LLM_NUM_CTX = 8192
CORRECTION_NUM_CTX = LLM_NUM_CTX
CLASSIFICATION_NUM_CTX = LLM_NUM_CTX

# Correction echoes the input back, so input and output both occupy the window:
# ~900 prompt tokens + 2 x 6000 B / 2.5 B per token ≈ 5700 tokens < 8192.
MAX_CORRECTION_SEGMENT_BYTES = 6000

# Classification only needs identifying parts of the document (issuer, number, date,
# title, recipient, signature): ~600 prompt tokens + 8000 B / 2.5 ≈ 3800 tokens < 8192.
MAX_CLASSIFICATION_CONTEXT_BYTES = 8000
_TAIL_SHARE = 0.25


def utf8_len(text: str) -> int:
    return len(text.encode("utf-8"))


def _pack(units: list[str], max_bytes: int) -> list[str]:
    """Greedily join consecutive units into pieces of at most max_bytes (lossless)."""
    pieces: list[str] = []
    current = ""
    for unit in units:
        if current and utf8_len(current) + utf8_len(unit) > max_bytes:
            pieces.append(current)
            current = ""
        current += unit
    if current:
        pieces.append(current)
    return pieces


def _hard_cut(text: str, max_bytes: int) -> list[str]:
    pieces: list[str] = []
    current = ""
    for char in text:
        if current and utf8_len(current) + utf8_len(char) > max_bytes:
            pieces.append(current)
            current = ""
        current += char
    if current:
        pieces.append(current)
    return pieces


# Split points from coarse to fine. Each lookbehind keeps the separator on the left piece,
# so "".join(pieces) always reproduces the original text exactly.
_SPLIT_LEVELS = (
    re.compile(r"(?<=\n\n)"),            # paragraphs
    re.compile(r"(?<=\n)"),              # lines
    re.compile(r"(?<=[.!?;:…])(?=\s)"),  # sentences
    re.compile(r"(?<=\s)(?=\S)"),        # words
)


def split_text_by_bytes(text: str, max_bytes: int = MAX_CORRECTION_SEGMENT_BYTES,
                        _level: int = 0) -> list[str]:
    """Split text into pieces of at most max_bytes, cutting at the coarsest boundary possible.

    The pieces concatenate back to the exact input. A normal page fits in one piece.
    """
    if max_bytes < 4:
        raise ValueError("max_bytes must allow at least one UTF-8 character")
    if utf8_len(text) <= max_bytes:
        if text:
            return [text]
        return []
    if _level >= len(_SPLIT_LEVELS):
        return _hard_cut(text, max_bytes)

    # Split at this level; any unit that is still too large is split again
    # at the next, finer level (paragraphs -> lines -> sentences -> words).
    units = []
    for unit in _SPLIT_LEVELS[_level].split(text):
        if unit:
            units.append(unit)
    pieces: list[str] = []
    for unit in units:
        if utf8_len(unit) > max_bytes:
            pieces.extend(split_text_by_bytes(unit, max_bytes, _level + 1))
        else:
            pieces.append(unit)
    return _pack(pieces, max_bytes)


def _clip_head(text: str, max_bytes: int) -> str:
    """Keep the first max_bytes bytes; a character cut in half is dropped."""
    encoded = text.encode("utf-8")
    return encoded[:max(0, max_bytes)].decode("utf-8", errors="ignore")


def _clip_tail(text: str, max_bytes: int) -> str:
    """Keep the last max_bytes bytes; a character cut in half is dropped."""
    if not max_bytes:
        return ""
    encoded = text.encode("utf-8")
    start = len(encoded) - max(0, max_bytes)
    return encoded[start:].decode("utf-8", errors="ignore")


def build_classification_context(
    pages: Sequence[tuple[str, str]],
    max_bytes: int = MAX_CLASSIFICATION_CONTEXT_BYTES,
) -> str:
    """Return page-tagged text for classification within max_bytes.

    Short documents are sent whole. For long ones the opening pages are kept (issuer,
    number, date, title, recipient), the end of the last page is kept (signature,
    "Nơi nhận"), and the omitted middle is marked so the model knows text was skipped.
    """
    blocks = []
    for page_id, text in pages:
        blocks.append(f"[{page_id}]\n{text}")
    whole = "\n\n".join(blocks)
    if utf8_len(whole) <= max_bytes:
        return whole

    # Too long: split the budget between the opening pages (head) and the end
    # of the last page (tail). A one-page document has no separate tail.
    marker_reserve = 96
    if len(pages) > 1:
        tail_budget = int(max_bytes * _TAIL_SHARE)
    else:
        tail_budget = 0
    head_budget = max_bytes - tail_budget - marker_reserve

    if tail_budget:
        head_blocks = blocks[:-1]  # the last page goes into the tail
    else:
        head_blocks = blocks

    head_parts: list[str] = []
    used = 0
    included = 0
    for index, block in enumerate(head_blocks):
        separator = 2 if head_parts else 0
        remaining = head_budget - used - separator
        if remaining <= 0:
            break
        if utf8_len(block) <= remaining:
            head_parts.append(block)
            used += utf8_len(block) + separator
            included = index + 1
            continue
        head_parts.append(_clip_head(block, remaining) + " …")
        included = index + 1
        break

    parts = list(head_parts)
    if tail_budget:
        last_id, last_text = pages[-1]
        omitted = len(pages) - 1 - included
        if omitted > 0:
            parts.append(f"[… lược bớt {omitted} trang ở giữa …]")
        tag = f"[{last_id} – phần cuối]\n"
        parts.append(tag + "… " + _clip_tail(last_text, tail_budget - utf8_len(tag) - 8))
    else:
        omitted = len(pages) - included
        if omitted > 0:
            parts.append(f"[… lược bớt {omitted} trang …]")
    return "\n\n".join(parts)
