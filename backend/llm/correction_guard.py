"""Conservative limits for automatic OCR corrections (not human edits)."""

import re
import unicodedata


def _base_letters(value: str) -> str:
    """Remove Vietnamese accents but keep upper/lower case, e.g. "Đà" -> "Da"."""
    # NFD splits a letter and its accent into separate characters.
    kept_chars = []
    for char in unicodedata.normalize("NFD", value):
        # "Mn" is the Unicode category of accent marks.
        if unicodedata.category(char) != "Mn":
            kept_chars.append(char)
    result = "".join(kept_chars)
    return result.replace("đ", "d").replace("Đ", "D")


def _one_edit(before: str, after: str) -> bool:
    """True if the words differ by at most one replaced, added or removed letter."""
    if len(before) == len(after):
        differences = 0
        for a, b in zip(before, after):
            if a != b:
                differences += 1
        return differences <= 1

    if abs(len(before) - len(after)) != 1:
        return False

    if len(before) < len(after):
        shorter = before
        longer = after
    else:
        shorter = after
        longer = before

    # Find the first position where the two words differ.
    index = len(shorter)
    for i, char in enumerate(shorter):
        if char != longer[i]:
            index = i
            break
    # Skipping one letter of the longer word must make the rest identical.
    return shorter[index:] == longer[index + 1:]


def constrain_corrections(raw_text: str, corrected_text: str) -> str:
    """Keep separators exact; accept diacritics or one letter edit per word.

    Ambiguous token alignment reverts the entire affected line. Capitalized
    words permit diacritics only to conservatively protect proper names.
    """
    # re.split keeps the separators: even indexes hold line contents and odd
    # indexes hold the line breaks between them.
    raw_lines = re.split(r"(\r\n|\r|\n)", raw_text)
    new_lines = re.split(r"(\r\n|\r|\n)", corrected_text)
    if len(raw_lines) != len(new_lines) or raw_lines[1::2] != new_lines[1::2]:
        return raw_text
    for index in range(0, len(raw_lines), 2):
        # Split each line into words (odd indexes) and the text between them (even indexes).
        original = re.split(r"(\w+)", unicodedata.normalize("NFC", raw_lines[index]))
        proposed = re.split(r"(\w+)", unicodedata.normalize("NFC", new_lines[index]))
        if len(original) != len(proposed) or original[::2] != proposed[::2]:
            continue
        changed = False
        for word_index in range(1, len(original), 2):
            before = original[word_index]
            after = proposed[word_index]
            if before == after or not before.isalpha() or not after.isalpha():
                continue
            base_before = _base_letters(before)
            base_after = _base_letters(after)

            # Allowed: only the accents changed, or (for lowercase words only)
            # one letter changed. Capitalized words may be names, so leave them.
            only_accents_changed = base_before == base_after
            small_lowercase_fix = (
                before.islower() and after.islower() and _one_edit(base_before, base_after)
            )
            if only_accents_changed or small_lowercase_fix:
                original[word_index] = after
                changed = True
        if changed:
            raw_lines[index] = "".join(original)
    return "".join(raw_lines)
