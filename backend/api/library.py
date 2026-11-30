"""Read-only access to finalized local documents."""
import json
import re
import shutil
import sqlite3
import tempfile
import unicodedata
import zipfile
from difflib import SequenceMatcher
from pathlib import Path, PurePosixPath
from urllib.parse import quote, unquote, urlsplit, urlunsplit
from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from typing import Literal
from backend.llm.document_chat import MAX_CHAT_CONTEXT_BYTES, MAX_QUESTION_BYTES, chat_with_document
from backend.api.library_search import run_library_search
from backend.llm.ollama_client import OllamaError

router = APIRouter(prefix="/api/library")
ROOT = Path(__file__).resolve().parents[2] / "storage"
RAW_ROOT = Path(__file__).resolve().parents[2] / "data" / "raw"
ALLOWED_LIBRARY_CATEGORIES = {"letter", "document", "official_letter", "meeting_minutes", "book"}
LEGACY_CATEGORY_GROUPS = {
    "letter": "letter", "email": "letter", "invitation": "letter",
    "notice": "official_letter", "announcement": "official_letter", "memo": "official_letter",
    "meeting_minutes": "meeting_minutes",
    "book": "book", "textbook": "book", "newspaper": "book", "magazine": "book",
}
MARKDOWN_LINK = re.compile(r"(?P<prefix>!\[[^\]]*\]\()(?P<target><[^>]*>|[^)\s]+)(?P<tail>[^)]*\))")
MARKDOWN_IMAGE_REFERENCE = re.compile(r"!\[(?P<alt>[^\]]*)\](?:\[(?P<label>[^\]]*)\])")
MARKDOWN_DEFINITION = re.compile(r"(?m)^(?P<prefix> {0,3}\[(?P<label>[^\]]+)\]:\s*)(?P<target><[^>]*>|[^\s]+)(?P<tail>.*)$")
HTML_IMAGE_SOURCE = re.compile(r"\bsrc\s*=\s*([\"'])(.*?)\1", re.IGNORECASE | re.DOTALL)


class ChatMessage(BaseModel):
    role: Literal['user', 'assistant']
    content: str = Field(min_length=1, max_length=12000)


class DocumentChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(default_factory=list, max_length=40)


def _is_valid_chat_history(messages: list[ChatMessage]) -> bool:
    """Messages must alternate user, assistant, user, ... and end with the user."""
    if not messages:
        return True
    if messages[0].role != 'user' or messages[-1].role != 'user':
        return False
    for index, message in enumerate(messages):
        if index % 2 == 0:
            expected_role = 'user'
        else:
            expected_role = 'assistant'
        if message.role != expected_role:
            return False
    return True


@router.post('/{document_id}/chat')
def document_chat(document_id: str, request: DocumentChatRequest):
    row = record(document_id)
    if not _is_valid_chat_history(request.messages):
        raise HTTPException(422, 'Lịch sử chat không hợp lệ.')

    # A last message starting with "@AI:" searches the whole library instead.
    if request.messages and request.messages[-1].content.lstrip().lower().startswith('@ai:'):
        question = request.messages[-1].content.lstrip()[4:].strip()
        if not question:
            raise HTTPException(422, 'Sau @AI: hãy nhập câu hỏi cần tìm.')
        try:
            return run_library_search(question)
        except OllamaError as exc:
            raise HTTPException(502, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(503, 'Không thể tìm kiếm thư viện lúc này.') from exc
    pages = []
    for filename in json.loads(row['digitized_page_paths']):
        pages.append(safe_file(filename).read_text(encoding='utf-8'))
    try:
        messages = [item.model_dump() for item in request.messages]
        answer, model, context_used = chat_with_document(summary(row)['name'], pages, messages)
        return {
            'answer': answer,
            'model': model,
            'document_id': document_id,
            'context_used_bytes': context_used,
            'context_limit_bytes': MAX_CHAT_CONTEXT_BYTES,
            'question_limit_bytes': MAX_QUESTION_BYTES,
        }
    except OllamaError as exc:
        raise HTTPException(502, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def safe_file(value: str, root: Path = ROOT) -> Path:
    path = Path(value).resolve()
    if not path.is_relative_to(root.resolve()) or not path.is_file():
        raise HTTPException(404, "Document file not found")
    return path


def records():
    database = ROOT / "metadata.sqlite3"
    if not database.is_file():
        return []
    with sqlite3.connect(database) as connection:
        connection.row_factory = sqlite3.Row
        query = "SELECT * FROM documents WHERE review_status = 'finalized' ORDER BY created_at DESC, document_id DESC"
        rows = []
        for row in connection.execute(query):
            rows.append(dict(row))
        return rows


def record(document_id: str):
    for row in records():
        if row["document_id"] == document_id:
            return row
    raise HTTPException(404, "Document not found")


def summary(row):
    source = Path(row["source_path"])
    # Uploaded files are stored as ".../<document name>/_source.pdf".
    if source.stem == "_source":
        name = source.parent.name
    else:
        name = source.stem
    if row.get("display_name"):
        name = row.get("display_name")
    return {
        "document_id": row["document_id"],
        "name": name,
        "label_name": row["label_name"],
        "page_count": row["page_count"],
        "created_at": row["created_at"],
    }


def normalize(text):
    """Lowercase the text and remove Vietnamese accents, e.g. "Đà Nẵng" -> "da nang"."""
    text = text.casefold().replace("đ", "d")
    # NFD splits a letter and its accent into separate characters.
    decomposed = unicodedata.normalize("NFD", text)
    kept_chars = []
    for char in decomposed:
        # "Mn" is the Unicode category of accent marks.
        if unicodedata.category(char) != "Mn":
            kept_chars.append(char)
    return "".join(kept_chars)


def _contains_all_terms(text: str, terms: list[str]) -> bool:
    normalized_text = normalize(text)
    for term in terms:
        if term not in normalized_text:
            return False
    return True


@router.get("")
def search_documents(q: str = "", offset: int = 0, limit: int = 20, label_name: str | None = None):
    terms = normalize(q.strip()).split()
    matches = []
    for row in records():
        if label_name:
            if label_name not in ALLOWED_LIBRARY_CATEGORIES:
                continue
            stored_category = LEGACY_CATEGORY_GROUPS.get(row["label_name"], row["label_name"])
            if stored_category not in ALLOWED_LIBRARY_CATEGORIES:
                stored_category = "document"
            if stored_category != label_name:
                continue
        item = summary(row)
        metadata_values = []
        for key in ("label_name", "document_type", "sender", "recipient", "date_time"):
            metadata_values.append(str(row.get(key) or ""))
        metadata = " ".join(metadata_values)
        text = item["name"] + " " + metadata

        # Only read the page files when the name and metadata do not match.
        if terms and not _contains_all_terms(text, terms):
            for filename in json.loads(row["digitized_page_paths"]):
                try:
                    text += "\n" + safe_file(filename).read_text(encoding="utf-8")
                except (HTTPException, OSError):
                    continue
        if _contains_all_terms(text, terms):
            matches.append(item)

    offset = max(0, offset)
    page_size = min(100, max(1, limit))  # between 1 and 100
    return {"items": matches[offset:offset + page_size], "total": len(matches)}


@router.get("/{document_id}")
def read_document(document_id: str):
    row = record(document_id)
    final_paths = json.loads(row["digitized_page_paths"])
    context_path = Path(row["digitized_dir"]) / "review_context.json"
    if context_path.is_file():
        review_path = context_path
    else:
        # Older documents have no review_context.json; look for the raw review instead.
        review_path = _find_raw_review(row["review_id"])
    review = {}
    if review_path:
        try:
            review = json.loads(review_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
    original_pages = {}
    for page in review.get("markdown_pages", []):
        original_pages[page.get("page_id")] = page
    approved_output = review.get("approved_output", "llm")
    try:
        edit_log = json.loads((Path(row["digitized_dir"]) / "edit_log.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        edit_log = []
    pages = []
    for index, filename in enumerate(final_paths):
        markdown = safe_file(filename).read_text(encoding="utf-8")
        page_id = f"page_{index + 1:03d}"
        source = original_pages.get(page_id, {})
        llm = source.get("llm_markdown", "")
        ocr = source.get("ocr_markdown", "")
        llm_changes = []
        if approved_output == "llm":
            model_ranges = _diff_ranges(ocr, llm, "llm", edit_log, page_id)
            llm_changes = _map_ranges(llm, markdown, model_ranges)
        # Manual edits are compared with the version the user started from.
        if approved_output == "llm":
            manual_base = llm
        else:
            manual_base = ocr
        manual_changes = _diff_ranges(manual_base, markdown, "user", edit_log, page_id)
        pages.append({
            "page_number": index + 1,
            "markdown": markdown,
            "llm_changes": llm_changes,
            "manual_changes": manual_changes,
        })

    result = summary(row)
    result["pages"] = pages
    return result


def _safe_export_name(value: str) -> str:
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value).strip(" .")
    return name[:120] or "document"


def _rewrite_local_image_url(value: str) -> str:
    parsed = urlsplit(value)
    if parsed.scheme or parsed.netloc or not parsed.path or parsed.path.startswith(("/", "\\")):
        return value
    path = PurePosixPath(unquote(parsed.path.replace("\\", "/")))
    parts_list = []
    for part in path.parts:
        if part not in {"", "."}:
            parts_list.append(part)
    parts = tuple(parts_list)
    if not parts or parts[0] != "images" or ".." in parts:
        return value
    rewritten_path = PurePosixPath("..", *parts).as_posix()
    return urlunsplit(("", "", quote(rewritten_path, safe="/@!$&'()*+,;=:-._~"), parsed.query, parsed.fragment))


def _is_bracketed(target: str) -> bool:
    """True for Markdown targets written as <path>."""
    return target.startswith("<") and target.endswith(">")


def _rewrite_markdown_image_paths(markdown: str) -> str:
    # Step 1: read reference definitions such as `[logo]: images/logo.png`.
    definitions = {}
    for definition in MARKDOWN_DEFINITION.finditer(markdown):
        label = definition.group("label").casefold()
        target = definition.group("target")
        if _is_bracketed(target):
            url = target[1:-1]
        else:
            url = target
        definitions[label] = _rewrite_local_image_url(url)

    # Step 2: turn reference images `![alt][logo]` into inline images `![alt](url)`.
    def inline_reference(match: re.Match[str]) -> str:
        label = match.group("label") or match.group("alt")
        target = definitions.get(label.casefold(), "")
        if not target:
            return match.group(0)
        return f"![{match.group('alt')}]({target})"

    markdown = MARKDOWN_IMAGE_REFERENCE.sub(inline_reference, markdown)

    # Step 3: rewrite inline image paths `![alt](images/a.png)`.
    def rewrite_markdown_link(match: re.Match[str]) -> str:
        target = match.group("target")
        is_bracketed = _is_bracketed(target)
        if is_bracketed:
            url = target[1:-1]
        else:
            url = target
        rewritten = _rewrite_local_image_url(url)
        if rewritten == url:
            return match.group(0)
        if is_bracketed:
            target_out = f"<{rewritten}>"
        else:
            target_out = rewritten
        return f"{match.group('prefix')}{target_out}{match.group('tail')}"

    rewritten = MARKDOWN_LINK.sub(rewrite_markdown_link, markdown)

    # Step 4: rewrite HTML image sources `<img src="images/a.png">`.
    def rewrite_html_source(match: re.Match[str]) -> str:
        quote_char = match.group(1)
        new_url = _rewrite_local_image_url(match.group(2))
        return f"src={quote_char}{new_url}{quote_char}"

    return HTML_IMAGE_SOURCE.sub(rewrite_html_source, rewritten)


@router.get("/{document_id}/download")
def download_document(document_id: str):
    row = record(document_id)
    title = summary(row)["name"]
    filename = _safe_export_name(title)
    source_pdf = safe_file(row["origin_pdf_path"])
    digitized_root = Path(row["digitized_dir"]).resolve()
    if not digitized_root.is_relative_to(ROOT.resolve()):
        raise HTTPException(404, "Document files not found")

    temp_dir = Path(tempfile.mkdtemp(prefix="library-export-"))
    try:
        # Join all pages into one Markdown file, separated by horizontal rules.
        page_texts = []
        for page_path in json.loads(row["digitized_page_paths"]):
            page_texts.append(safe_file(page_path).read_text(encoding="utf-8"))
        markdown = "\n\n---\n\n".join(page_texts)
        markdown_path = temp_dir / f"{filename}.md"
        archive_path = temp_dir / f"{filename}.zip"

        image_root = (digitized_root / "images").resolve()
        staged_images = temp_dir / "images"
        staged_images.mkdir(parents=True, exist_ok=True)
        if image_root.is_relative_to(digitized_root) and image_root.is_dir():
            for image_path in image_root.rglob("*"):
                try:
                    resolved_image = image_path.resolve(strict=True)
                except OSError:
                    continue
                if resolved_image.is_relative_to(image_root) and resolved_image.is_file():
                    archive_name = PurePosixPath("images", *image_path.relative_to(image_root).parts)
                    destination = temp_dir.joinpath(*archive_name.parts)
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(resolved_image, destination)

        markdown = _rewrite_markdown_image_paths(markdown)
        markdown_path.write_text(markdown, encoding="utf-8")

        with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.write(markdown_path, PurePosixPath("digitization", markdown_path.name).as_posix())
            archive.write(source_pdf, PurePosixPath("origin", source_pdf.name).as_posix())
            image_archive_root = temp_dir / "images"
            if image_archive_root.is_dir():
                for path in image_archive_root.rglob("*"):
                    if path.is_file():
                        archive.write(path, path.relative_to(temp_dir).as_posix())
    except HTTPException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
    except Exception as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise HTTPException(500, f"Không thể tạo gói tải xuống: {exc}") from exc

    return FileResponse(
        archive_path,
        media_type="application/zip",
        filename=f"{filename}.zip",
        background=BackgroundTask(shutil.rmtree, temp_dir, ignore_errors=True),
    )


def _review_matches(path: Path, review_id: str) -> bool:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return payload.get("review_id") == review_id
    except (OSError, ValueError):
        return False


def _find_raw_review(review_id: str) -> Path | None:
    for path in RAW_ROOT.glob("*/review.json"):
        if _review_matches(path, review_id):
            return path
    return None


def _find_log_entry(entries: list[dict], changed: str) -> dict | None:
    """Return the first edit-log entry whose new text is part of `changed`."""
    for item in entries:
        if item.get("after") and item["after"] in changed:
            return item
    return None


def _change_title(entry: dict | None, actor: str, before_text: str, changed: str) -> str:
    """Build the tooltip text shown when hovering over a highlighted change."""
    if entry:
        if entry.get("actor_name"):
            who = entry.get("actor_name")
        elif actor == "llm":
            who = "LLM"
        else:
            who = "Người dùng"
        operation = entry.get("operation") or "sửa"
        content_type = entry.get("content_type") or "văn bản"
        return (
            f"{who} · {operation} {content_type}\n"
            f"Trước: {entry.get('before', '')}\n"
            f"Sau: {entry.get('after', '')}"
        )

    if actor == "llm":
        heading = "LLM chỉnh sửa"
    else:
        heading = "Người dùng chỉnh sửa"
    return heading + f"\nTrước: {before_text}\nSau: {changed}"


def _diff_ranges(before: str, after: str, actor: str, log: list[dict], page_id: str):
    # Only edit-log entries from this actor on this page are relevant.
    entries = []
    for item in log:
        if item.get("actor") == actor and item.get("page_id") == page_id:
            entries.append(item)

    result = []
    matcher = SequenceMatcher(None, before, after, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        # Skip unchanged text and pure deletions (nothing to highlight in `after`).
        if tag == "equal" or j1 == j2:
            continue
        changed = after[j1:j2]
        entry = _find_log_entry(entries, changed)
        title = _change_title(entry, actor, before[i1:i2], changed)
        result.append({
            "start": _utf16_offset(after, j1),
            "end": _utf16_offset(after, j2),
            # Python offsets are kept for _map_ranges and removed there.
            "_python_start": j1,
            "_python_end": j2,
            "before": before[i1:i2],
            "after": changed,
            "title": title,
        })
    return result


def _utf16_offset(text: str, offset: int) -> int:
    return len(text[:offset].encode("utf-16-le")) // 2


def _map_ranges(source: str, target: str, ranges: list[dict]):
    """Map model spans through unchanged sections into finalized Markdown."""
    mapped = []
    matcher = SequenceMatcher(None, source, target, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag != "equal":
            continue
        # Text in source[i1:i2] appears unchanged at target[j1:j2].
        for change in ranges:
            start = max(i1, int(change["_python_start"]))
            end = min(i2, int(change["_python_end"]))
            if start < end:
                mapped_change = {}
                for key, value in change.items():
                    if not key.startswith("_python_"):
                        mapped_change[key] = value
                mapped_change["start"] = _utf16_offset(target, j1 + start - i1)
                mapped_change["end"] = _utf16_offset(target, j1 + end - i1)
                mapped.append(mapped_change)
    return mapped


@router.get("/{document_id}/original")
def original(document_id: str):
    return FileResponse(safe_file(record(document_id)["origin_pdf_path"]), media_type="application/pdf")


@router.get("/{document_id}/assets/{asset_path:path}")
def asset(document_id: str, asset_path: str):
    row = record(document_id)
    root = Path(row["digitized_dir"]).resolve()
    if not root.is_relative_to(ROOT.resolve()):
        raise HTTPException(404, "Document file not found")
    try:
        return FileResponse(safe_file(str(root / asset_path), root))
    except HTTPException:
        # Older finalized documents may not have copied OCR crops yet.
        for review_path in RAW_ROOT.glob("*/review.json"):
            try:
                payload = json.loads(review_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if payload.get("review_id") != row["review_id"]:
                continue
            raw_root = review_path.parent.resolve()
            try:
                recovered = safe_file(str(raw_root / asset_path), raw_root)
            except HTTPException:
                break
            return FileResponse(recovered)
        raise HTTPException(404, "Document image not found")
