import logging
from pathlib import Path
from typing import Any, Iterable


# Upper bound on tokens generated for ONE layout block (a paragraph, table, seal...).
# A dense full-page text block needs well under 2,000 tokens. Without a bound the
# VLM can fall into a repetition loop on a stamp/signature/blurred table and never
# stop (observed: GPU at 100% for 6 h without finishing an 8-page PDF). 4096 is
# PaddleX's own default; the local backend ignores repetition_penalty.
MAX_NEW_TOKENS_PER_BLOCK = 4096

# Pages per layout-detection batch. PaddleX's default of 8 makes the pipeline
# yield results only after every 8 pages, so progress jumped 0/10 -> 8/10.
# One page per batch yields each page as soon as it is recognised.
LAYOUT_BATCH_SIZE = 1
PIPELINE_NAME = "PaddleOCR-VL-1.6"


def _warmup_cuda_embedding() -> None:
    """Load the BF16 embedding kernel before allocating OCR model weights.

    On WSL, loading it lazily at the first VLM forward has intermittently
    stalled inside cuLibraryGetModule with almost all VRAM already occupied.
    Synchronize here so initialization finishes before PaddleX starts workers.
    """
    import paddle

    paddle.set_device("gpu:0")
    token_ids = paddle.to_tensor([0, 1], dtype="int64")
    weights = paddle.ones([2, 8], dtype="bfloat16")
    paddle.nn.functional.embedding(token_ids, weights)
    paddle.device.cuda.synchronize()
    logging.getLogger(__name__).info("CUDA BF16 embedding warm-up completed.")


class PaddleOCRVLEngine:
    """Thin reusable adapter around PaddleOCR-VL."""

    def __init__(self, pipeline: Any | None = None) -> None:
        if pipeline is None:
            try:
                _warmup_cuda_embedding()
                from paddleocr import PaddleOCRVL
                from paddlex.inference import load_pipeline_config
            except ImportError as exc:
                raise RuntimeError(
                    'PaddleOCR-VL is unavailable. Install '
                    '"paddleocr[doc-parser]" and a compatible PaddlePaddle '
                    "inference runtime."
                ) from exc

            config = load_pipeline_config(PIPELINE_NAME)
            config["SubModules"]["LayoutDetection"]["batch_size"] = LAYOUT_BATCH_SIZE
            pipeline = PaddleOCRVL(
                paddlex_config=config,
                use_doc_orientation_classify=True,
                use_doc_unwarping=True,
                device="gpu:0",
            )

        self.pipeline = pipeline

    def predict(self, input_path: str | Path) -> Iterable[Any]:
        """Yield native PaddleOCR-VL results as each page finishes."""
        predict_iter = getattr(self.pipeline, "predict_iter", None)
        if predict_iter is None:
            # Keep compatibility with injected test/custom pipelines that only
            # implement the public predict() method.
            yield from self.pipeline.predict(input=str(input_path))
            return

        yield from predict_iter(
            input=str(input_path),
            max_new_tokens=MAX_NEW_TOKENS_PER_BLOCK,
        )

    def close(self) -> None:
        """Close PaddleX models and their inference runners."""
        close = getattr(self.pipeline, "close", None)
        if callable(close):
            close()
