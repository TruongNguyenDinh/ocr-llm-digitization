import json
from pathlib import Path
from typing import Any, Iterable
from uuid import uuid4

from .client import ChatClient, LLMClientError
from .context_budget import (
    CLASSIFICATION_NUM_CTX,
    CORRECTION_NUM_CTX,
    MAX_CORRECTION_SEGMENT_BYTES,
    build_classification_context,
    split_text_by_bytes,
)
from .correction_guard import constrain_corrections
from .ollama_client import OllamaClient
from .markdown_review import preserve_protected_content
from .prompts import CLASSIFICATION_SYSTEM_PROMPT, CORRECTION_SYSTEM_PROMPT
from .schemas import (
    CorrectedPage,
    LLMResponseError,
    PageText,
    ReviewDraft,
    parse_corrected_text,
    parse_metadata,
)


class LLMWorkflowError(RuntimeError):
    """Raised when local LLM processing fails for a document or page."""


def load_labels(path: str | Path | None = None) -> dict[str, str]:
    if path is not None:
        label_path = Path(path)
    else:
        label_path = Path(__file__).with_name("labels.json")
    try:
        data = json.loads(label_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise LLMWorkflowError(f"Could not load label registry {label_path}: {exc}") from exc
    if not isinstance(data, dict) or not data:
        raise LLMWorkflowError("Label registry must be a non-empty JSON object")
    labels = {}
    for code, name in data.items():
        labels[str(code)] = str(name)
    if "0" not in labels:
        raise LLMWorkflowError("Label registry must define code '0' as fallback")
    return labels


class LocalLLMWorkflow:
    def __init__(
        self,
        client: ChatClient | None = None,
        labels: dict[str, str] | None = None,
        provider: str = "qwen",
    ) -> None:
        if provider != "qwen":
            raise ValueError(f"Unsupported LLM provider: {provider}")
        self.provider = provider
        if client is None:
            client = OllamaClient()
        self.client = client
        self.model = getattr(client, "model", "unknown")
        if labels is None:
            labels = load_labels()
        self.labels = labels

    def _correct_segment(self, page_id: str, segment: str, part: int, parts: int) -> str:
        # Send only the text between leading/trailing whitespace and reattach it unchanged,
        # so the segments still concatenate to the exact page layout.
        core = segment.strip()
        if not core:
            return segment
        lead = segment[: len(segment) - len(segment.lstrip())]
        trail = segment[len(segment.rstrip()):]
        label = f"Trang {page_id}"
        if parts > 1:
            label += f", phần {part}/{parts}"
        response = self.client.chat(
            [
                {"role": "system", "content": CORRECTION_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": (
                        f"{label}. Sửa lỗi OCR trong phần dữ liệu sau.\n"
                        f"<document_page>\n{core}\n</document_page>"
                    ),
                },
            ],
            response_format={
                "type": "object",
                "properties": {"corrected_text": {"type": "string"}},
                "required": ["corrected_text"],
            },
            num_ctx=CORRECTION_NUM_CTX,
        )
        # Keep only safe typo fixes, then restore formulas and other protected spans.
        suggested = parse_corrected_text(response)
        constrained = constrain_corrections(core, suggested)
        corrected = preserve_protected_content(core, constrained)
        return lead + corrected + trail

    def _correct_page(self, page: PageText) -> str:
        """Correct one page; a page larger than the segment budget is corrected in parts."""
        segments = split_text_by_bytes(page.text, MAX_CORRECTION_SEGMENT_BYTES)
        if not segments:
            return page.text
        corrected_segments = []
        for index, segment in enumerate(segments, start=1):
            corrected_segments.append(
                self._correct_segment(page.page_id, segment, index, len(segments))
            )
        return "".join(corrected_segments)

    def classification_request(
        self, document_text: str
    ) -> tuple[list[dict[str, str]], dict[str, Any]]:
        """Messages and JSON schema for the classification/metadata call."""
        label_lines = []
        for code, name in sorted(self.labels.items()):
            label_lines.append(f"- {code}: {name}")
        label_list = "\n".join(label_lines)
        messages = [
            {"role": "system", "content": CLASSIFICATION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": (
                    f"Danh sách nhãn:\n{label_list}\n\n"
                    "Trích xuất thông tin từ toàn bộ văn bản theo trang:\n"
                    f"<document>\n{document_text}\n</document>"
                ),
            },
        ]
        response_format = {
            "type": "object",
            "properties": {
                "label_code": {"type": "string", "enum": sorted(self.labels)},
                "sender": {"type": ["string", "null"]},
                "recipient": {"type": ["string", "null"]},
                "date_time": {"type": ["string", "null"]},
                "document_type": {"type": "string"},
            },
            "required": ["label_code", "sender", "recipient", "date_time", "document_type"],
        }
        return messages, response_format

    def process_pages(
        self,
        pages: Iterable[PageText | dict[str, Any]],
        *,
        document_name: str = "document",
        source_path: str = "",
        raw_document_dir: str = "",
    ) -> ReviewDraft:
        normalized_pages: list[PageText] = []
        for page in pages:
            if isinstance(page, PageText):
                normalized_pages.append(page)
            elif isinstance(page, dict):
                normalized_pages.append(PageText(str(page["page_id"]), str(page["text"])))
            else:
                raise TypeError("Each page must be PageText or a page mapping")
        if not normalized_pages:
            raise LLMWorkflowError("Cannot process a document with no OCR pages")
        page_ids = [page.page_id for page in normalized_pages]
        if len(page_ids) != len(set(page_ids)):
            raise LLMWorkflowError("OCR page IDs must be unique")

        try:
            self.client.ensure_model_available()
        except LLMClientError as exc:
            raise LLMWorkflowError(
                f"{self.provider.title()} is unavailable for {document_name}: {exc}"
            ) from exc

        corrected_pages: list[CorrectedPage] = []
        for page in normalized_pages:
            try:
                corrected_text = self._correct_page(page)
            except (LLMClientError, LLMResponseError, KeyError, TypeError) as exc:
                raise LLMWorkflowError(
                    f"Could not correct page {page.page_id} of {document_name}: {exc}"
                ) from exc
            corrected_pages.append(
                CorrectedPage(
                    page_id=page.page_id,
                    raw_text=page.text,
                    corrected_text=corrected_text,
                )
            )

        # Bounded excerpt instead of the whole document: a long document no longer
        # overflows the model window (Ollama would silently drop the opening pages).
        page_texts = []
        for page in corrected_pages:
            page_texts.append((page.page_id, page.corrected_text))
        corrected_document = build_classification_context(page_texts)
        messages, response_format = self.classification_request(corrected_document)
        try:
            metadata_response = self.client.chat(
                messages, response_format=response_format, num_ctx=CLASSIFICATION_NUM_CTX
            )
            metadata = parse_metadata(metadata_response, self.labels)
        except (LLMClientError, LLMResponseError) as exc:
            raise LLMWorkflowError(
                f"Could not classify/extract metadata for {document_name}: {exc}"
            ) from exc

        return ReviewDraft(
            review_id=uuid4().hex,
            document_name=document_name,
            source_path=source_path,
            raw_document_dir=raw_document_dir,
            page_count=len(corrected_pages),
            pages=corrected_pages,
            metadata=metadata,
            provider=self.provider,
            model=self.model,
        )
