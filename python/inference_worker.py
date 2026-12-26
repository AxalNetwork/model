"""Optional local inference worker. JSON Lines over stdin and stdout, protocol version 1.

Request:  {"v": 1, "id": "...", "method": "describe" | "generate", "params": {...}}
Response: {"v": 1, "id": "...", "ok": true, "result": {...}}
      or  {"v": 1, "id": "...", "ok": false, "error": {"code": "...", "message": "..."}}

Standard library only. A real backend (for example MLX, owned by issue #11) is a Python file with
create() returning an object that has describe() and generate(params). Pass its path with --backend.
Nothing here downloads weights: the parent process sets the offline variables.
"""

import argparse
import importlib.util
import json
import sys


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


def handle(backend, line):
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
            result = backend.generate(message["params"])
        else:
            raise BackendError("ADAPTER_PROTOCOL", "unknown method")
        return {"v": 1, "id": request_id, "ok": True, "result": result}
    except BackendError as error:
        code, text = error.code, str(error)
    except Exception as error:  # Name the type only: a message could repeat the prompt.
        code, text = "ADAPTER_PROTOCOL", type(error).__name__
    return {"v": 1, "id": request_id, "ok": False, "error": {"code": code, "message": text}}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", default="synthetic")
    args = parser.parse_args()
    protocol = sys.stdout
    sys.stdout = sys.stderr  # A library that prints cannot corrupt the protocol.
    try:
        backend = load_backend(args.backend)
    except Exception as error:
        print(f"backend failed to load: {type(error).__name__}", file=sys.stderr)
        return 3
    for line in sys.stdin:
        protocol.write(json.dumps(handle(backend, line), ensure_ascii=True, separators=(",", ":")) + "\n")
        protocol.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
