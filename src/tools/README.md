# Tool broker

The only way for an engineering agent to reach a tool. Issue #13. It decides with the
[authorization contract](../../security/AUTHORIZATION.md) and treats every answer as untrusted.

**No network transport is included.** Only synthetic servers on reserved `.invalid` and `.test` names
can be registered, and the tests use an in-process mock.

```ts
const answer = await broker.call({ toolId, args, idempotencyKey, signed }, signal);
if (!answer.ok) return refuse(answer.code);
prompt.add(renderForModel(answer.result)); // the only form that may reach a model
```

Build `signed` with `toolRequestId`. The request id covers the registration, the arguments and the
intent, so the signature covers them too. The broker keeps a private copy of the validated arguments
and bound request across credential and transport waits.

## What a call goes through

1. The tool is registered, its sponsor's signature is good, and the sponsor may still sponsor tools.
2. The arguments fit the pinned schema and byte limit, and contain no credential.
3. The sponsor's connection is connected. Its token has exactly this issuer, audience, client, subject
   and scope, and neither the token nor the consent has expired.
4. The policy engine allows it and the ledger reserves the cost of every attempt.
5. The intent is new. A finished one is answered from storage. One that is running, or whose effect is
   unclear, is refused.
6. The rate limit has room.
7. The server still announces exactly the tool that was approved, its description included.
8. Steps 1, 3 and 4 hold again, immediately before the call is sent.
9. The answer is one JSON-RPC result from the same origin, within the byte limit, and fits the schema.
   The broker checks authority again before it releases the answer.

Each verdict is in the audit log. A call that names a valid task also gets an `OperationReceipt`.

## Rules worth knowing

- **There are seven families of tool.** None is a shell, a URL fetch or a product write. Schemas must be
  closed and bounded.
- **The sponsor owns the tool.** A change needs a higher version and a new signature.
- **The credential goes to the transport only.** The broker rejects a response that echoes the credential.
  Vault and transport diagnostics stay out of public refusals and receipts.
- **An answer starts nothing.** It has no field that the broker reads as a request.
- **Effects are never retried.** After an unclear one, a person approves `happened` or
  `did_not_happen`, and only the second lets the intent run again.
- **After a crash, call `recover()` once before new calls.** It returns the money of calls that were never
  sent and keeps the rest held as unknown. A call that recovery ended can no longer send or settle anything.

## Limits

- The broker checks what the issuer says about a token. The server must verify the token itself.
- `ConnectionPort` needs a real credential store. None is included.
- The check for instruction-like text finds common wording only. The real control is that the output has no authority.
- A server can change a tool between the listing and the call. The output schema still applies, and an effect is limited to what the token allows.
- Stored answers stay in the local database until it is deleted. There is no retention job yet.
- The engine, the ledger and the broker must share one database. Only then are authorizing, reserving and claiming one
  commit, so that a crash leaves no money held for a call that nobody recorded.
