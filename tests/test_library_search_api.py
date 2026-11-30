import unittest
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api.library_search import router
from backend.api.library import router as library_router
from backend.llm.ollama_client import OllamaError


class LibrarySearchApiTests(unittest.TestCase):
    def test_search_answers_from_passages_and_lists_unique_document_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / "page.md"
            path.write_text("Bổ nhiệm ông A.\n\nQuyết định bổ nhiệm.", encoding="utf-8")
            indexer = SimpleNamespace(storage_root=root, embedder=None,
                vector_index=SimpleNamespace(count=lambda: 0),
                repository=SimpleNamespace(
                    list_finalized_documents=lambda: [{"document_id": "doc-1", "display_name": "Quyết định",
                        "digitized_page_paths": [str(path)], "index_status": "failed"}],
                    get_index_status=lambda: {"failed": 1}))
            with patch("backend.api.library_search._get_service", return_value=indexer), \
                    patch("backend.api.library_search.OllamaClient") as client:
                client.return_value.model = "qwen-test"
                client.return_value.chat.side_effect = [
                    '{"terms":["bổ nhiệm"],"entities":[],"dates":[],"identifiers":[]}',
                    '{"found": true, "answer": "Ông A được bổ nhiệm theo Quyết định [Quyết định, trang 1], '
                    '[Tài liệu: Quyết định, trang 2]."}',
                ]
                response = self.client.post("/api/library/search-ai", json={"question": "Ai được bổ nhiệm?"})
                self.assertEqual(client.return_value.chat.call_count, 2)
                # The answer call reads the matching passage text.
                answer_messages = client.return_value.chat.call_args_list[1].args[0]
                self.assertIn("Bổ nhiệm ông A", answer_messages[0]["content"])
            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertEqual(payload["total"], 1)
            # Both passages come from doc-1, so it is listed once, as a link without text.
            self.assertEqual([item["document_id"] for item in payload["results"]], ["doc-1"])
            self.assertEqual(payload["results"][0]["snippet"], "")
            self.assertEqual({item["document_id"] for item in payload["citations"]}, {"doc-1"})
            # Page citations are removed: the document links below the answer already point to the sources.
            self.assertEqual(payload["answer"], "Ông A được bổ nhiệm theo Quyết định.")

    def test_search_lists_no_document_when_passages_do_not_cover_the_question(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / "page.md"
            path.write_text("Cơ quan quản lý hồ sơ nhân sự.", encoding="utf-8")
            indexer = SimpleNamespace(storage_root=root, embedder=None,
                vector_index=SimpleNamespace(count=lambda: 0),
                repository=SimpleNamespace(
                    list_finalized_documents=lambda: [{"document_id": "doc-1", "display_name": "Hồ sơ",
                        "digitized_page_paths": [str(path)], "index_status": "failed"}],
                    get_index_status=lambda: {"failed": 1}))
            with patch("backend.api.library_search._get_service", return_value=indexer), \
                    patch("backend.api.library_search.OllamaClient") as client:
                client.return_value.model = "qwen-test"
                client.return_value.chat.side_effect = [
                    '{"terms":["quản lý"],"entities":[],"dates":[],"identifiers":[]}',
                    '{"found": false, "answer": "Thư viện chưa có tài liệu phù hợp."}',
                ]
                response = self.client.post("/api/library/search-ai", json={"question": "quản lý dự án phần mềm"})
            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertEqual(payload["total"], 0)
            self.assertEqual(payload["results"], [])
            self.assertEqual(payload["citations"], [])
            self.assertEqual(payload["answer"], "Thư viện chưa có tài liệu phù hợp.")

    def test_search_keeps_document_links_when_answer_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / "page.md"
            path.write_text("Bổ nhiệm ông A.", encoding="utf-8")
            indexer = SimpleNamespace(storage_root=root, embedder=None,
                vector_index=SimpleNamespace(count=lambda: 0),
                repository=SimpleNamespace(
                    list_finalized_documents=lambda: [{"document_id": "doc-1", "display_name": "Quyết định",
                        "digitized_page_paths": [str(path)], "index_status": "failed"}],
                    get_index_status=lambda: {"failed": 1}))
            with patch("backend.api.library_search._get_service", return_value=indexer), \
                    patch("backend.api.library_search.OllamaClient") as client:
                client.return_value.model = "qwen-test"
                client.return_value.chat.side_effect = [
                    '{"terms":["bổ nhiệm"],"entities":[],"dates":[],"identifiers":[]}',
                    OllamaError("timeout"),
                    'Mình tìm thấy tài liệu liên quan. Bạn mở liên kết bên dưới nhé.',
                ]
                response = self.client.post("/api/library/search-ai", json={"question": "bổ nhiệm"})
            self.assertEqual(response.status_code, 200, response.text)
            payload = response.json()
            self.assertEqual([item["document_id"] for item in payload["results"]], ["doc-1"])
            self.assertEqual(payload["answer"], 'Mình tìm thấy tài liệu liên quan. Bạn mở liên kết bên dưới nhé.')

    def setUp(self):
        self.app = FastAPI()
        self.app.include_router(router)
        self.client = TestClient(self.app)

    def test_search_ai_returns_answer_sources_terms_and_page_metadata(self):
        result = {
            "answer": "Ông A được bổ nhiệm năm 2020. [Quyết định, trang 2]",
            "model": "qwen3:8b",
            "extracted_terms": {"terms": ["bổ nhiệm"], "entities": ["Ông A"], "dates": ["2020"], "identifiers": []},
            "citations": [{"document_id": "doc-1", "document_name": "Quyết định", "page_number": 2,
                           "snippet": "Bổ nhiệm ông A năm 2020.", "score": 1.5}],
            "results": [{"document_id": "doc-1", "document_name": "Quyết định", "page_number": 2,
                         "snippet": "Bổ nhiệm ông A năm 2020.", "score": 1.5}],
            "page": 0, "page_size": 20, "total": 1, "context_used_bytes": 90,
            "index_status": {"indexed": 1, "pending": 0, "failed": 0},
        }
        with patch("backend.api.library_search.run_library_search", return_value=result):
            response = self.client.post("/api/library/search-ai", json={"question": "Ông A bổ nhiệm năm nào?"})
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(payload["answer"], result["answer"])
        self.assertEqual(payload["citations"][0]["page_number"], 2)
        self.assertEqual(payload["index_status"]["indexed"], 1)

    def test_rejects_empty_search_question(self):
        response = self.client.post("/api/library/search-ai", json={"question": " "})
        self.assertEqual(response.status_code, 422)

    def test_document_chat_routes_ai_command_to_global_search(self):
        app = FastAPI()
        app.include_router(library_router)
        client = TestClient(app)
        with patch("backend.api.library.record", return_value={"document_id": "doc-1"}), \
                patch("backend.api.library.run_library_search", return_value={"answer": "found"}) as search:
            response = client.post("/api/library/doc-1/chat", json={
                "messages": [{"role": "user", "content": "@AI: Ông A được bổ nhiệm năm nào?"}],
            })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["answer"], "found")
        search.assert_called_once_with("Ông A được bổ nhiệm năm nào?")


if __name__ == "__main__":
    unittest.main()
