"""Global semantic search and answer routes."""

from dataclasses import asdict
import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from backend.api.indexing import _get_service
from backend.llm.library_search import (
    LibrarySearchService,
    answer_library_question,
    introduce_library_results,
    unique_documents,
)
from backend.llm.ollama_client import OllamaClient, OllamaError


router = APIRouter(prefix="/api/library")
logger = logging.getLogger(__name__)

# How many of the best passages the model reads to answer the question.
ANSWER_PASSAGES = 6
# Enough to rank every passage of the library in one search call.
ALL_PASSAGES = 100_000


class SearchAIRequest(BaseModel):
    question: str = Field(min_length=1, max_length=12000)
    page: int = Field(default=0, ge=0)
    page_size: int = Field(default=20, ge=1)


def run_library_search(question: str, page: int = 0, page_size: int = 20) -> dict[str, object]:
    indexer = _get_service()
    model = OllamaClient()
    searcher = LibrarySearchService(
        indexer.repository, indexer.vector_index, indexer.embedder, model,
        storage_root=indexer.storage_root)

    # One search over passages: the best passages answer the question,
    # and the documents they come from are listed as links.
    search_page = searcher.search_library(question, 0, ALL_PASSAGES)
    passages = search_page.results
    documents = unique_documents(passages)

    answer = introduce_library_results(question, 0, model)
    citations = []
    context_used_bytes = 0
    if documents:
        try:
            grounded = answer_library_question(question, passages[:ANSWER_PASSAGES], model)
            answer = grounded.answer
            context_used_bytes = grounded.context_used_bytes
            if grounded.found:
                citations = [asdict(item) for item in grounded.citations]
            else:
                # The best passages only share common words with the question:
                # listing their documents would show unrelated files.
                documents = []
        except (OllamaError, ValueError):
            # A failed answer must not hide the documents that were found.
            logger.warning("Library answer failed; returning document links only", exc_info=True)
            answer = introduce_library_results(question, len(documents), model)

    start = page * page_size
    page_documents = documents[start:start + page_size]
    terms = search_page.extracted_terms
    return {
        "answer": answer,
        "model": model.model,
        "extracted_terms": {
            "terms": terms.terms,
            "entities": terms.entities,
            "dates": terms.dates,
            "identifiers": terms.identifiers,
        },
        "citations": citations,
        "results": [asdict(item) for item in page_documents],
        "page": page,
        "page_size": page_size,
        "total": len(documents),
        "context_used_bytes": context_used_bytes,
        "index_status": indexer.repository.get_index_status(),
    }


@router.post("/search-ai")
def search_ai(request: SearchAIRequest) -> dict[str, object]:
    if not request.question.strip():
        raise HTTPException(422, "Nhập nội dung cần tìm kiếm.")
    try:
        return run_library_search(request.question.strip(), request.page, request.page_size)
    except OllamaError as exc:
        raise HTTPException(502, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:
        logger.exception("Global document search failed")
        raise HTTPException(503, "Không thể tìm kiếm thư viện lúc này.") from exc
