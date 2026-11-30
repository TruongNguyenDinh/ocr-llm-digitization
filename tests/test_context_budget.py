import json
import unittest

from backend.llm.context_budget import (
    MAX_CLASSIFICATION_CONTEXT_BYTES,
    MAX_CORRECTION_SEGMENT_BYTES,
    build_classification_context,
    split_text_by_bytes,
    utf8_len,
)
from backend.llm.document_chat import MAX_DOCUMENT_CONTEXT_BYTES, _retrieve_passages
from backend.llm.document_index import split_markdown_pages
from backend.llm.workflow import LocalLLMWorkflow

PARAGRAPH = "Căn cứ Luật Tổ chức chính quyền địa phương ngày 16 tháng 6 năm 2025; xét đề nghị của Sở Nội vụ.\n"


class EchoClient:
    """Fake Ollama client: returns the page unchanged and records every request."""

    model = "fake"

    def __init__(self):
        self.calls = []

    def ensure_model_available(self):
        pass

    def chat(self, messages, response_format=None, *, num_ctx=None):
        self.calls.append({"messages": messages, "num_ctx": num_ctx})
        user = messages[-1]["content"]
        if "<document_page>" in user:
            text = user.split("<document_page>\n", 1)[1].rsplit("\n</document_page>", 1)[0]
            return json.dumps({"corrected_text": text}, ensure_ascii=False)
        return json.dumps({"label_code": "0", "sender": None, "recipient": None,
                           "date_time": None, "document_type": "unclassified"})


class SplitTextTests(unittest.TestCase):
    def test_normal_page_is_one_segment(self):
        text = PARAGRAPH * 10
        self.assertEqual(split_text_by_bytes(text), [text])

    def test_long_page_is_split_losslessly_within_budget(self):
        text = (PARAGRAPH * 8 + "\n") * 20
        pieces = split_text_by_bytes(text, 2000)
        self.assertGreater(len(pieces), 1)
        self.assertEqual("".join(pieces), text)
        self.assertTrue(all(utf8_len(piece) <= 2000 for piece in pieces))

    def test_text_without_breaks_falls_back_to_words_and_characters(self):
        words = "nghịquyết " * 600
        self.assertEqual("".join(split_text_by_bytes(words, 500)), words)
        solid = "ạ" * 1000
        pieces = split_text_by_bytes(solid, 301)
        self.assertEqual("".join(pieces), solid)
        self.assertTrue(all(utf8_len(piece) <= 301 for piece in pieces))


class ClassificationContextTests(unittest.TestCase):
    def test_short_document_is_sent_whole(self):
        pages = [("page_001", "Quyết định số 1"), ("page_002", "Nơi nhận: VT")]
        self.assertEqual(build_classification_context(pages),
                         "[page_001]\nQuyết định số 1\n\n[page_002]\nNơi nhận: VT")

    def test_long_document_keeps_opening_and_signature_within_budget(self):
        pages = [(f"page_{i:03d}", f"TRANG {i}\n" + PARAGRAPH * 30) for i in range(1, 101)]
        pages[-1] = ("page_100", PARAGRAPH * 30 + "KT. CHỦ TỊCH\nNguyễn Văn A")
        context = build_classification_context(pages)
        self.assertLessEqual(utf8_len(context), MAX_CLASSIFICATION_CONTEXT_BYTES)
        self.assertIn("[page_001]\nTRANG 1", context)
        self.assertIn("lược bớt", context)
        self.assertTrue(context.endswith("Nguyễn Văn A"))


class DocumentChatChunkTests(unittest.TestCase):
    def test_document_number_is_retrieved_with_its_date(self):
        header = "Số: 729/QĐ-TTg\n\nHà Nội, ngày 23 tháng 4 năm 2026\n\nQUYẾT ĐỊNH\nPhê chuẩn kết quả bầu"
        pages = [header + "\n\n" + PARAGRAPH * 3] + [PARAGRAPH * 20] * 40
        passages = _retrieve_passages(pages, "Văn bản số 729/QĐ-TTg được ban hành ngày nào?")
        self.assertIn("Số: 729/QĐ-TTg\n\nHà Nội, ngày 23 tháng 4 năm 2026", passages)
        self.assertLessEqual(utf8_len(passages), MAX_DOCUMENT_CONTEXT_BYTES)


class IndexPassageTests(unittest.TestCase):
    def test_short_paragraphs_are_packed_per_page(self):
        page = "Số: 729/QĐ-TTg\n\nHà Nội, ngày 23 tháng 4 năm 2026\n\nQUYẾT ĐỊNH\n\n" + PARAGRAPH * 30
        passages = split_markdown_pages([page, "Trang hai."])
        self.assertIn("Số: 729/QĐ-TTg\n\nHà Nội, ngày 23 tháng 4 năm 2026", passages[0].text)
        self.assertTrue(all(len(p.text) <= 1200 for p in passages))
        self.assertEqual([p.chunk_index for p in passages], list(range(len(passages))))
        self.assertEqual(passages[-1].page_number, 2)


class WorkflowBudgetTests(unittest.TestCase):
    def test_every_request_is_bounded_and_text_is_preserved(self):
        long_page = (PARAGRAPH * 20 + "\n") * 15  # far above one segment
        pages = [{"page_id": f"page_{i:03d}", "text": long_page} for i in range(1, 31)]
        client = EchoClient()
        draft = LocalLLMWorkflow(client=client, labels={"0": "unclassified"}).process_pages(pages)

        self.assertEqual([page.corrected_text for page in draft.pages], [long_page] * 30)
        correction_calls = [c for c in client.calls if "<document_page>" in c["messages"][-1]["content"]]
        self.assertGreater(len(correction_calls), 30)
        for call in client.calls:
            self.assertEqual(call["num_ctx"], 8192)
        for call in correction_calls:
            self.assertLessEqual(utf8_len(call["messages"][-1]["content"]), MAX_CORRECTION_SEGMENT_BYTES + 200)
        classification = client.calls[-1]["messages"][-1]["content"]
        self.assertLessEqual(utf8_len(classification), MAX_CLASSIFICATION_CONTEXT_BYTES + 400)


if __name__ == "__main__":
    unittest.main()
