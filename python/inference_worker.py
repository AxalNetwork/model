"""Optional local inference worker. JSON Lines over stdin and stdout, protocol version 1.

Request:  {"v": 1, "id": "...", "method": "describe" | "generate", "params": {...}}
          With "stream": true, a backend may send pieces of the text first. It is then called as generate(params, emit).
Piece:    {"v": 1, "id": "...", "piece": "..."}
Response: {"v": 1, "id": "...", "ok": true, "result": {...}}
      or  {"v": 1, "id": "...", "ok": false, "error": {"code": "...", "message": "..."}}

Standard library only. A real backend (for example MLX, owned by issue #11) is a Python file with
create() returning an object that has describe() and generate(params). Pass its path with --backend.
Nothing here downloads weights: the parent process sets the offline variables.
"""

import argparse
import importlib.util
import json
import os
import select
import sys
import threading
import time


class BackendError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class SyntheticBackend:
    """Deterministic echo, for protocol tests."""

    def describe(self):
        return {
            "adapterId": "python-synthetic", "modelId": "synthetic-echo", "revision": "1",
            "weightsDigest": None, "quantization": None, "locality": "synthetic",
        }

    def generate(self, params):
        words = params["messages"][-1]["content"].split()
        kept = words[: params["maxOutputTokens"]]
        return {
            "requestId": params["requestId"], "text": " ".join(kept),
            "finishReason": "length" if len(kept) < len(words) else "stop",
            "usage": {"inputTokens": len(words), "outputTokens": len(kept), "measured": False},
        }


def load_backend(name):
    if name == "synthetic":
        return SyntheticBackend()
    spec = importlib.util.spec_from_file_location("axal_backend", name)
    if spec is None or spec.loader is None:
        raise BackendError("ADAPTER_UNAVAILABLE", "backend file cannot be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.create()


def handle(backend, line, send=None):
    request_id = None
    try:
        message = json.loads(line)
        if not isinstance(message, dict):
            raise BackendError("ADAPTER_PROTOCOL", "expected an object")
        request_id = message.get("id")
        if message.get("v") != 1:
            raise BackendError("ADAPTER_PROTOCOL", "unsupported protocol version")
        method = message.get("method")
        if method == "describe":
            result = backend.describe()
        elif method == "generate":
            if message.get("stream") is True and send is not None:
                def emit(piece):
                    if piece:
                        send({"v": 1, "id": request_id, "piece": str(piece)})
                result = backend.generate(message["params"], emit)
            else:
                result = backend.generate(message["params"])
        else:
            raise BackendError("ADAPTER_PROTOCOL", "unknown method")
        return {"v": 1, "id": request_id, "ok": True, "result": result}
    except BackendError as error:
        code, text = error.code, str(error)
    except Exception as error:  # Name the type only: a message could repeat the prompt.
        code, text = "ADAPTER_PROTOCOL", type(error).__name__
        # A backend cannot import BackendError, so it marks an error whose message is safe to pass on.
        if isinstance(getattr(error, "axal_code", None), str):
            code, text = error.axal_code, str(error)
    return {"v": 1, "id": request_id, "ok": False, "error": {"code": code, "message": text}}


def end_with(parent):
    """Ends this process when its parent is gone. Otherwise a model would keep working, and keep its memory, for nobody."""
    # Inside a confinement the parent has no number. There, a closed input tells that it is gone. Data is not read here.
    ended = select.poll()
    ended.register(0, 0)
    while os.getppid() == parent and (parent != 0 or not ended.poll(0)):
        time.sleep(0.5)
    os._exit(4)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", default="synthetic")
    args = parser.parse_args()
    threading.Thread(target=end_with, args=(os.getppid(),), daemon=True).start()
    protocol = sys.stdout
    sys.stdout = sys.stderr  # A library that prints cannot corrupt the protocol.
    try:
        backend = load_backend(args.backend)
    except Exception as error:
        print(f"backend failed to load: {type(error).__name__}", file=sys.stderr)
        return 3

    def send(message):
        protocol.write(json.dumps(message, ensure_ascii=True, separators=(",", ":")) + "\n")
        protocol.flush()

    for line in sys.stdin:
        send(handle(backend, line, send))
    return 0


if __name__ == "__main__":
    sys.exit(main())
