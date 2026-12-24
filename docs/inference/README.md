# Local inference gateway

`InferenceGateway.run(request, signal)` in `src/inference/index.ts` is the only way to a model. It
returns `completed`, `refused` (nothing ran), `failed` (it ran and was paid for) or `review_required`.

## What it checks, in order

1. The authorizer from #4 allows this use. High risk also needs a human review.
2. Evidence from #9 is permitted, current, unchanged and no more sensitive than the request.
3. The complete prompt contains no credential or private link.
4. A model is eligible: rights, qualification for this task on this machine, context, memory, price.
5. The budget holds the worst case, and the machine has memory for the model.
6. The loaded weights, runtime version and chat template equal the registry entry.
7. The output matches its schema. A tool call is only a proposal and is never executed here.

`result.route.considered` lists every registered model with all the reasons that ruled it out. Among the
eligible models the cheapest wins, then the fastest, then the most accurate, then the lowest id.

## Offline by default

- Local adapters connect to `127.0.0.1`, `::1` or a Unix socket. They do not resolve names, use proxies
  or follow redirects.
- The Python worker runs with the Hugging Face offline variables set. A repository name is refused.
- A hosted model needs a hosted policy in the constructor, `allowHosted` on the request, `public` data
  and approval of the exact payload. No hosted adapter is included; the tests use a mock.
- When a model fails, the gateway reports it. The planner may ask again with `exclude`. Nothing switches
  to another model, local or hosted, by itself.

## Adapters

| | MLX-LM 0.32.2 | llama.cpp | Ollama |
| --- | --- | --- | --- |
| How it runs | Own process, started by the gateway | `llama-server`, started by an operator | Ollama, started by an operator |
| Text, reasoning, tool proposals | Yes | Yes | Yes |
| Output constrained to a schema | No, checked afterwards | Yes, and checked | Yes, and checked |
| Embeddings | No | Yes | Yes |
| Reranking | No | Yes | No API |
| Images | No | Yes, with a projector file | Yes |
| Exact token count before the call | Yes | Yes | No, so the byte count is used |
| Memory freed by the gateway | Yes | No | No |
| Identity | SHA-256 of each file | SHA-256 of each file | Manifest digest |

`mlx-embeddings` is GPL-3.0, so MLX embeddings are left out. llama.cpp (MIT) serves both retrieval models.

Start `llama-server` with `--offline` and a Unix socket, for example
`--host /run/axal/coder.sock`. Ollama can forward some models to its cloud; the adapter refuses any model
with a remote host.

**No adapter has run against a real runtime yet.** The tests use the documented message formats, a real
local socket and stub MLX modules.

## Ports for other sessions

| Port | Owner | Default without it |
| --- | --- | --- |
| `Authorizer` | #4, #13 | Required |
| `EvidenceSource` | #9 | A request with evidence is refused |
| `BudgetLedger` | #12 | Required |

## Cost of a call that was stopped

A cancelled local call does not report its tokens. The gateway bills the full reservation, because
nothing on this machine can cost more. For a hosted call only the provider knows, so the charge stays
unresolved until somebody reconciles it.
