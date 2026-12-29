"""MLX-LM backend for python/inference_worker.py. Written against mlx-lm 0.32.2.

AXAL_MLX_MODEL is a directory that already holds the weights. A repository name is refused, because
mlx_lm.load would download it. Weights load on the first request, after the parent checked their hashes.
"""

import importlib.metadata
import os
import time


class Refused(Exception):
    """The worker passes `code` on. The message never repeats the prompt."""

    def __init__(self, code, message):
        super().__init__(message)
        self.axal_code = code


class Backend:
    def __init__(self):
        self.path = os.environ.get("AXAL_MLX_MODEL", "")
        self.context = int(os.environ.get("AXAL_MLX_CONTEXT", "0"))
        if not (os.path.isabs(self.path) and os.path.isdir(self.path)):
            raise FileNotFoundError("a local model directory is required")
        self.model = None
        self.tokenizer = None
        self.control = ()

    def _load(self):
        if self.model is None:
            from mlx_lm import load
            self.model, self.tokenizer = load(self.path, trust_remote_code=False)
            added = getattr(self.tokenizer, "added_tokens_decoder", {}).values()
            self.control = tuple(t.content for t in added if t.special and t.content.strip())

    def describe(self):
        version = f"{importlib.metadata.version('mlx-lm')}+mlx-{importlib.metadata.version('mlx')}"
        return {
            "adapterId": "mlx-lm", "modelId": os.path.basename(self.path), "revision": version,
            "weightsDigest": None, "quantization": None, "locality": "local",
        }

    def generate(self, params, emit=None):
        import mlx.core as mx
        from mlx_lm import stream_generate
        from mlx_lm.sample_utils import make_sampler

        self._load()
        # The tokenizer reads these as the frame of the conversation, wherever they stand. In a message they would
        # let a document speak as the system.
        if any(c in m["content"] for m in params["messages"] for c in self.control):
            raise Refused("CONTROL_TOKEN", "a message holds a control token of this model")
        prompt = self.tokenizer.apply_chat_template(
            params["messages"], add_generation_prompt=True, tokenize=True,
            enable_thinking=bool(params.get("reasoning")),
        )
        prompt = list(prompt)
        limit = params["maxOutputTokens"]
        base = {"requestId": params["requestId"], "text": "", "finishReason": "stop"}
        if params.get("countOnly"):
            return {**base, "usage": {"inputTokens": len(prompt), "outputTokens": 0, "measured": True}}
        if len(prompt) + limit > self.context:
            raise Refused("CONTEXT_EXCEEDED", "the prompt and the answer do not fit")

        mx.random.seed(params["seed"])
        mx.reset_peak_memory()
        sampler = make_sampler(temp=params["temperatureMilli"] / 1000)
        parts, last, first = [], None, None
        for last in stream_generate(self.model, self.tokenizer, prompt, max_tokens=limit, sampler=sampler):
            if first is None:
                first = time.monotonic()
            parts.append(last.text)
            if emit and last.text:
                emit(last.text)
        if last is None or last.finish_reason not in ("stop", "length"):
            raise RuntimeError("generation ended early")
        return {
            **base, "text": "".join(parts), "finishReason": last.finish_reason,
            "usage": {"inputTokens": len(prompt), "outputTokens": last.generation_tokens, "measured": True},
            "axal": {
                # The caller subtracts this from its own clock, so waiting and loading count too.
                "afterFirstTokenMs": round((time.monotonic() - first) * 1000),
                "peakMemoryBytes": int(mx.get_peak_memory()),
            },
        }


def create():
    return Backend()
