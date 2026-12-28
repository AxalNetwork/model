# What discovery can and cannot find

The operations of the connector, compared with Cloudflare's API document. Issues #33 and #66. For each kind of
resource and its state in one read, see [Inventory](inventory.md#coverage-of-each-kind).

Checked on 27 December 2026: the current document has version 4.0.0, 4,159 operations and the same digest as the one in
`contracts/openapi-extract.json`. None of the operations has drifted.

## R2 and jurisdictions

| Part | State |
| --- | --- |
| `r2.list`, `r2.get` | send `cf-r2-jurisdiction` for `eu`, `us`, `fedramp` and `fedramp-high`. Each has its own cursor |
| Which ones are asked | only those in the profile, the manifest and the grant. **Others are never probed** and appear as a gap |
| The same name in two jurisdictions | two buckets with two ids |
| Bucket metrics | Cloudflare writes `eu_name` there. An operation asks for that with `prefixed: true`; the caller sees `name`. An answer for another bucket is discarded |
| Bucket names with `_` | refused. R2 does not allow them, and they could pretend to be a jurisdiction |

No core operation uses `prefixed` yet. The metric reads in `observations/` belong to another session.

## Kinds without an operation

A Worker that is bound to one of them gives a typed gap with `unsupported`. #66 decided to leave them like this, because
nothing in the inventory needs more. The API has a read for each, so this is a choice and no limit of Cloudflare.

| Kind | Read in the API | Needs | What a new operation has to leave out |
| --- | --- | --- | --- |
| Hyperdrive | `/hyperdrive/configs` | `Hyperdrive Read` | host, user, database and access client of the origin |
| Pipelines | `/pipelines/v1/pipelines`. The older `/pipelines` is deprecated | `Pipelines Read` | the SQL |
| Secrets Store | `/secrets_store/stores` | `Secrets Store Read` | the list of secrets with their comments. The API does not return their values |
| mTLS certificates | `/mtls_certificates` | `Account: SSL and Certificates Read` | the certificate itself |
| Dispatch namespaces | `/workers/dispatch/namespaces` | `Workers Scripts Read` | who created or changed it, and the scripts inside |
| Pages | `/pages/projects` | `Pages Metadata Read` or `Pages Read` | build settings, variables and the source repository |
| Analytics Engine | only `/analytics_engine/sql` | `Account Analytics Read` | **not possible here:** it needs free SQL, which the connector does not take |

All paths start with `/accounts/{account_id}`. Each new operation needs a permission that no credential has today. So
the owner decides first, and the number of operations to qualify grows from 56.
