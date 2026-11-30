# Local Semantic Document Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add keyword and `/AI:` semantic search across finalized documents from both Dashboard search and chat, with clickable page citations.

**Architecture:** SQLite remains the authority for finalized documents and metadata. Ollama extracts query terms, creates multilingual embeddings, and generates grounded answers; persistent Qdrant local mode stores per-page passage vectors. Indexing runs after final save and through an idempotent backfill path; the browser receives paginated search results and opens cited documents in the existing Dashboard viewer.

**Tech Stack:** Python 3.10+, FastAPI, SQLite, `qdrant-client`, Ollama `/api/embed`, existing React/TypeScript/Vite frontend, Node built-in tests and Python unittest.

**Spec:** `docs/superpowers/specs/2026-11-21-local-semantic-document-search-design.md`

## Global Constraints

- Only finalized documents are searchable; SQLite metadata and approved Markdown remain canonical.
- Qdrant local data is persisted under application storage, ignored by Git, and opened by one backend process at a time.
- Ollama performs query extraction, embedding, and grounded response generation locally; no cloud data transfer.
- There is no fixed cap on extracted keywords or matching document results; result browsing uses pagination.
- Embedding model name is configurable; changing it requires a full vector reindex.
- Indexing failure must not undo a successful document save and must support retry.

## Review Focus

- Query extraction returns no terms or malformed output: retain the original question as the retrieval query and report no grounded answer if no evidence matches.
- Vietnamese diacritics, `đ/ d`, names, years, and decision numbers: use both lexical matching and vector similarity.
- Re-saving or backfilling unchanged documents: hashes prevent duplicate/stale passage points.
- Missing embedding model or unavailable Ollama: saved document remains available; index status shows failure/pending and retry works.
- Citation opens another document while chat search is active: preserve the global chat history and navigate to the exact document/page.

---

### Task 1: Local embedding client and persistent Qdrant index

**Files:**
- Create: `backend/llm/embedding_client.py`
- Create: `backend/llm/vector_store.py`
- Modify: `requirements.txt`
- Modify: `.gitignore`
- Test: `tests/test_vector_store.py`

**Interfaces:**
- Produces `OllamaEmbeddingClient.embed(texts: Sequence[str]) -> list[list[float]]`.
- Produces `LocalPassageIndex.upsert_document(document_id: str, passages: Sequence[Passage]) -> None`, `search(vector: list[float], filters: ...) -> list[ScoredPassage]`, and `delete_document(document_id: str) -> None`.
- `Passage` contains `page_number`, `chunk_index`, `text`, and `content_hash`; `ScoredPassage` adds `document_id` and `score`.

- [ ] **Step 1: Write failing tests** for persistent collection creation, deterministic passage IDs, upsert idempotence, document filters, and delete.
- [ ] **Step 2: Run tests and confirm failure** with missing index/client interfaces.
- [ ] **Step 3: Implement Ollama batch embedding** through `/api/embed`, configurable by `OLLAMA_EMBEDDING_MODEL` (default `embeddinggemma`); validate response vector counts and dimensions.
- [ ] **Step 4: Implement Qdrant local collection** under `storage/vector_index`, cosine distance, deterministic UUIDs from document/page/chunk/hash, and payload indexes for document ID.
- [ ] **Step 5: Add `qdrant-client` dependency** and ignore `storage/vector_index/` explicitly.
- [ ] **Step 6: Run `python -m unittest discover -s tests -p test_vector_store.py -v`**; expect persistence and idempotence checks to pass.

### Task 2: Passage chunking, document indexing, and backfill status

**Files:**
- Create: `backend/llm/document_index.py`
- Modify: `backend/storage/repository.py`
- Modify: `backend/storage/service.py`
- Create: `backend/api/indexing.py`
- Modify: `backend/api/app.py`
- Test: `tests/test_document_index.py`
- Test: `tests/test_indexing_api.py`

**Interfaces:**
- Produces `split_markdown_pages(pages: Sequence[str], max_chars: int, overlap: int) -> list[Passage]` preserving page numbers.
- Produces `index_document(document_id: str) -> IndexStatus` and `backfill_documents() -> BackfillStatus`.
- API `GET /api/library/index-status` returns indexed, pending, and failed counts; `POST /api/library/reindex` schedules retry/backfill and returns job ID/status.

- [ ] **Step 1: Write failing tests** for paragraph/sentence chunking, page metadata, stable hashes, skipping unchanged documents, and retrying failed items.
- [ ] **Step 2: Run tests and confirm failure** before implementation.
- [ ] **Step 3: Add index status columns/migration** to SQLite metadata with `pending`, `indexed`, `failed`, hash, and timestamp; default existing finalized records to pending.
- [ ] **Step 4: Implement passage splitting and indexing** from approved digitized Markdown only; update Qdrant points and SQLite status idempotently.
- [ ] **Step 5: Connect finalization to background indexing** after the document transaction succeeds. Catch indexing errors, preserve finalized document, record failed status, and log retry detail; backfill recovers jobs interrupted by process exit.
- [ ] **Step 6: Add startup backfill/retry service and API** for finalized records only; delete stale points when indexed content hash changes.
- [ ] **Step 7: Run indexing tests**; assert failed embeddings do not roll back finalization and repeated backfill creates no duplicates.

### Task 3: LLM query extraction, hybrid retrieval, and grounded answer service

**Files:**
- Modify: `backend/llm/document_chat.py`
- Create: `backend/llm/library_search.py`
- Modify: `backend/llm/prompts.py`
- Test: `tests/test_library_search.py`

**Interfaces:**
- Produces `extract_search_query(question: str) -> SearchTerms` with original query, terms, proper names/entities, dates, and identifiers.
- Produces `search_library(question: str, page: int = 0, page_size: int = 20) -> SearchPage`.
- Produces `answer_library_question(question: str, citations: Sequence[ScoredPassage]) -> GroundedAnswer` with answer and source citations.

- [ ] **Step 1: Write failing tests** for extraction schema validation, Vietnamese normalization, lexical/vector rank fusion, finalized-only filtering, pagination without an overall result cap, and no-evidence answers.
- [ ] **Step 2: Run tests and confirm failure** before implementation.
- [ ] **Step 3: Implement a local extraction prompt** that only extracts information present in the user question and never invents terms or facts; on malformed output, continue using the original question.
- [ ] **Step 4: Embed one enriched query** built from the original question plus extracted terms/entities, and query Qdrant only after extraction finishes.
- [ ] **Step 5: Add lexical scoring** over finalized approved Markdown and fuse with Qdrant scores; preserve exact-name, year, and identifier matches. Return every matching record page through pagination without a fixed total-result limit.
- [ ] **Step 6: Build grounded answer context** from retrieved passages within model context capacity; cite document IDs and page numbers, and state when the retrieved evidence is insufficient.
- [ ] **Step 7: Run search tests** covering vector-only, lexical-only, combined, empty, malformed extraction, and irrelevant evidence.

### Task 4: Search and chat API contracts

**Files:**
- Modify: `backend/api/library.py`
- Create: `backend/api/library_search.py`
- Modify: `backend/api/app.py`
- Test: `tests/test_library_search_api.py`

**Interfaces:**
- `POST /api/library/search-ai` accepts `{question, page, page_size}` and returns `{answer, extracted_terms, citations, results, page, page_size, total, index_status}`.
- Each citation/result includes `document_id`, `document_name`, `page_number`, `snippet`, and relevance scores.
- `POST /api/library/{document_id}/chat` continues current-document chat for ordinary questions and routes `/AI:` messages through global search service.

- [ ] **Step 1: Write failing API tests** for both `/AI:` entry paths, ordinary document chat compatibility, citation shape, pagination, and finalized-only access.
- [ ] **Step 2: Run tests and confirm failure** before implementation.
- [ ] **Step 3: Implement request/response schemas and routes**; strip `/AI:` prefix at API boundary but preserve original user-visible message.
- [ ] **Step 4: Validate document IDs against SQLite before returning any citation** and use existing document/page viewer URL behavior.
- [ ] **Step 5: Run API tests**; verify failures from Ollama/Qdrant become clear HTTP errors while existing document chat remains functional.

### Task 5: `/AI:` in Dashboard search and persistent global chat

**Files:**
- Modify: `frontend/src/pages/DashboardPage.tsx`
- Modify: `frontend/src/components/ChatPanel.tsx`
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/App.css`
- Modify: `frontend/src/services/llmApi.ts`
- Test: `frontend/tests/librarySearch.test.mjs`

**Interfaces:**
- Produces frontend service `searchLibraryAI(question: string, page: number, pageSize: number, signal?: AbortSignal) -> Promise<SearchAIResponse>`.
- Dashboard owns global chat-search history and selected citation page; ChatPanel receives controlled messages/callbacks while preserving existing per-document chat behavior.

- [ ] **Step 1: Write failing frontend tests** for slash parsing in either input, preventing ordinary queries from invoking AI search, preserving messages while opening citations, and rendering source cards.
- [ ] **Step 2: Run tests and confirm failure** before implementation.
- [ ] **Step 3: Add typed API service and `/AI:` handling** to both search input and chat composer; show user message immediately, then assistant answer and source cards.
- [ ] **Step 4: Keep global search history in Dashboard state** while selecting a document; clicking a result selects its ID and page and updates the viewer without remounting/clearing global chat.
- [ ] **Step 5: Add paged result controls** without imposing a fixed total result count; display extraction terms and indexing status only where useful for user understanding.
- [ ] **Step 6: Run frontend test suite and `npm run build`**; expect source cards to open the matching document and preserve chat history.

### Task 6: Operational documentation and full verification

**Files:**
- Modify: `README.md`
- Modify: `.env.example` if present
- Test: existing backend and frontend suites

- [ ] **Step 1: Document first-time setup** including `ollama pull embeddinggemma`, configured embedding model, local index location, and single-backend-process constraint.
- [ ] **Step 2: Document index status, backfill/retry, model-change reindex, and recovery** without exposing local storage paths in the UI.
- [ ] **Step 3: Run backend verification:** `python -m unittest discover -s tests -v`.
- [ ] **Step 4: Run frontend verification:** `npm run build` and `node --test tests/*.test.mjs`.
- [ ] **Step 5: Exercise manual acceptance flow** with one old finalized document and one new document; test ordinary keyword search, `/AI:` in both inputs, no evidence, citation navigation, and history retention.
- [ ] **Step 6: Review `git diff --check` and report any model-download or local hardware requirements.**
