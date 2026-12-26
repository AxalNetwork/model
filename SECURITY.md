# Security

## Report a problem

Do not open a public issue for a vulnerability or a leaked secret. Use a private channel from the
[StudioOS security policy](https://github.com/AxalNetwork/StudioOS/blob/main/SECURITY.md) and say
that it concerns `AxalNetwork/model`. If a credential reached Git, revoke it first. Removing the
commit does not make it safe again.

## What must never be here

This repository is public. Keep out credentials, customer or venture data, private document text or
links, production logs, contact details, model weights, databases, indexes and embeddings. Local
state belongs in the ignored folders `/.axal/` and `/private/`.

`npm run validate` scans every publishable file for well-known credential formats, private Drive
links and home directory paths. It is a backstop. A clean scan does not prove that text is public.

## What the foundation does and does not protect

- **Digests** show that a record changed. They do not show who wrote it. Anyone who can write the
  database can also write a consistent digest, so identity and signing need the controls in #4.
- **Decisions** cover one exact subject digest, a list of actions and a time window. The caller must
  also check revocation and the identity of the decider.
- **The offline test guard** covers the test process. Child processes are covered in CI, where the
  suite also runs without a network interface.
- **The Python worker** gets a minimal environment, but it is not sandboxed. Only run backend files you trust.
- **SQLite files** are created with owner-only permissions and are not encrypted. Use disk encryption.
