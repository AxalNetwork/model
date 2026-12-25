# What intake, retrieval, memory and research use from other sessions

## Shared contracts (issue #2)

Built on `#shared` at commit `14281c2` of [PR 42](https://github.com/AxalNetwork/model/pull/42): canonical
digests, `AxalError`, record validation and the test records. Refusals from this module carry the code
`INTAKE_REFUSED`.

| Shared record | How it is used |
|---|---|
| `Decision` with `decisionType: "rights"` | `rightsFromDecision` turns it into the per-use form the rights gate evaluates |
| `SourceRef` | The exact revision a rights decision is about |

The actions that grant each use are `rights.store`, `rights.index`, `rights.retrieve`,
`rights.commercial`, `rights.train` and `rights.redistribute`.

`Decision` has no field for purpose, so the caller supplies it. A purpose field would let the gate check
it against what the reviewer approved.

## Code graph (issue #8)

Retrieval uses the published `GraphQueries` interface, read only and at one commit. A graph for another
commit is refused. Text comes from the Git object store, because graph nodes carry positions and no text.

## Evaluation cases (issue #5)

Retrieval needs frozen cases with a question, the expected source spans, whether abstention is the right
answer, and a declared split. Sealed cases should reach the scorer only, never the index or the memory.

## Identity (issue #4)

Admission and rights both depend on two people being different. These modules compare principal strings.
They need an authenticated principal to replace that.
