# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Local OCR + LLM digitization tool for (mostly Vietnamese) documents: PaddleOCR-VL extracts pages, a local Ollama model (`qwen3:8b`) suggests OCR corrections and metadata, a human approves the result, and approved documents go into a searchable library. User-facing strings, README and prompts are in Vietnamese.

## Commands

Run everything from the repo root inside WSL/Ubuntu with `.venv` activated (Python 3.10+; install PaddlePaddle for the machine's CPU/GPU first).

```bash
python -m pip install -r requirements.txt
ollama pull qwen3:8b && ollama pull embeddinggemma   # keep Ollama running

uvicorn backend.api.app:app --host 0.0.0.0 --port 8000   # backend API
python -m backend.run_ocr path/to/document.pdf           # CLI: OCR only
python -m backend.run_digitization path/to/document.pdf  # CLI: OCR + LLM -> review.json (never finalizes)

# Python tests (unittest, no pytest config)
python -m unittest discover -s tests
python -m unittest tests.test_correction_guard
python -m unittest tests.test_correction_guard.CorrectionGuardTests.test_reject_synonym_and_proper_name_replacement
```

Frontend (React 19 + Vite + TypeScript, in `frontend/`):

```bash
cd frontend
cp .env.example .env        # leave VITE_API_BASE_URL empty to use the Vite /api proxy -> 127.0.0.1:8000
npm install
npm run dev -- --host 0.0.0.0
npm run build               # tsc -b && vite build
npm run lint
node tests/formulas.test.mjs   # frontend tests are standalone node scripts (Vite SSR-loads src modules); run each one directly
```

Environment variables: `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_TIMEOUT_SECONDS` (unset = no timeout), `OLLAMA_EMBEDDING_MODEL`, `OLLAMA_EMBEDDING_DIMENSIONS` (default 768), `OLLAMA_VECTOR_SCORE_THRESHOLD` (default 0.35), `DIGITIZATION_USER_ID` (default `local_user`; no auth exists), `FRONTEND_ORIGINS` (CORS).

Note: AGENTS.md says there are no web routes or tests. That is outdated. The FastAPI app and both test suites above exist. Its other rules still apply.

## Architecture

**Pipeline stages and data separation.** Keep three kinds of text apart: raw OCR output, LLM suggestions, and user-approved text. Only approved text is ever persisted to `storage/`.

1. **OCR** (`backend/ocr_vl/`): `pipeline.process_document` writes `data/raw/{document_name}/` with `page_NNN.json`, `page_NNN.md`, `page_NNN.txt` per page plus `_source.*` (the uploaded original). Page IDs `page_001`, `page_002`, … are stable and must be preserved; downstream code validates the exact contiguous sequence across all three file types.
   - The API never runs Paddle in-process. `backend/api/app.py` runs each job in a single-worker `ThreadPoolExecutor` (one document at a time to avoid GPU contention). That thread spawns `python -m backend.ocr_vl.worker` as a subprocess. The worker sends progress as `OCR_EVENT:{json}` lines on stdout and redirects Paddle's own stdout to stderr so the protocol stays clean. Cancellation kills the process group and removes partial output. Job state (`backend/api/jobs.py`) lives in memory only and is lost on restart. Once a job reaches a terminal status, later updates cannot overwrite it.
2. **LLM review** (`backend/llm/`, orchestrated by `backend/document_workflow.py`): `LocalLLMWorkflow.process_pages` corrects each page's plain text with a JSON-schema-constrained Ollama chat. It then makes one classification/metadata call over the whole document, using labels from `backend/llm/labels.json` (code `"0"` is the required fallback). LLM output passes two guards:
   - `correction_guard.constrain_corrections` accepts only OCR-typo/diacritic fixes. It rejects word substitutions, punctuation/spacing changes and synonym or name changes.
   - `markdown_review.preserve_protected_content` restores formulas and other protected spans.
   - `markdown_review.build_markdown_review` maps the plain-text corrections back onto the OCR Markdown, so tables, headings, math, images and block order follow the OCR output. It raises `MarkdownMappingError` if it can't.
   - The draft is saved as `review.json` next to the raw outputs (`review_store.py`).
3. **Human review/finalize**: the frontend `ReviewModal` shows the OCR and LLM versions side by side. `POST /api/llm/reviews/{id}/finalize` requires approved content for every page exactly once, then calls `backend.storage.finalize_review(review_id, user_id, approved_pages, ...)`. Output:
   - approved pages and `edit_log.json` under `storage/digitization/{label}/{user_id}_{sequence}/`
   - the source as one PDF under `storage/origin/{label}/` (images are converted, PDFs copied unchanged)
   - metadata in SQLite `storage/metadata.sqlite3` (`storage/repository.py`)
4. **Library and AI search**: after finalize, a background task indexes the document into a local Qdrant store at `storage/vector_index/`. This uses `document_index.py`, `vector_store.py`, and `embedding_client.py`, which talks to Ollama `embeddinggemma`. SQLite and the Markdown files are the source of truth; the vector index can be rebuilt (`POST /api/library/reindex?rebuild=true`), and the API backfills on startup (`indexing.start_startup_backfill`). Only one backend process may use the local Qdrant directory at a time. Search queries prefixed with `@AI:` go through `llm/library_search.py`: extract keywords, run vector + keyword search, then give a grounded answer with page citations.

API routers: `app.py` holds OCR jobs, LLM review, finalize, preview and asset serving. `api/library.py`, `api/indexing.py` and `api/library_search.py` cover the library. Keep the services in `backend/llm` and `backend/storage` framework-independent; routes should stay thin wrappers.

## Conventions

- `backend/LoRA/` is a separate, gitignored training/evaluation area. Don't modify it for the Ollama workflow.
- `LocalLLMWorkflow` only supports `provider="qwen"`. Gemini was removed.
- Don't commit source documents, `data/`, `storage/`, `models/`, `output/`, model weights or `.env` files.
- Design specs and implementation plans for past features live in `docs/superpowers/specs/` and `docs/superpowers/plans/`.
