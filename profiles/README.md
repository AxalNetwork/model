# Specialist profiles

`profiles.json` lists the 14 roles from the programme and the venture workflow analyst (#28). A profile is configuration. It narrows what a
task may use and never adds a permission: a step still needs an approved plan, a lease and a path grant.

| Field | Meaning |
| --- | --- |
| `role` | `coordinate`, `read`, `write`, `test` or `review`. Only `write` profiles can change files |
| `context` | Kinds of evidence the profile may be shown |
| `tools` | Tool names it may ask the tool broker (#13) for |
| `models` | Model classes the gateway (#11) may choose from. These are classes, not model names |
| `writeScopes` | StudioOS paths a writer can be granted, at most |
| `outputs` | What the step must produce |
| `limits` | Ceilings for one step. A task budget can only be lower |

No profile can write `wrangler.toml`, `.github/`, package manifests or agent instructions. A change
there needs a new profile and its own review.

`venture-workflow-analyst` is an engineer's tool. It reads the source of a StudioOS workflow, the graph, decisions
and issues, and no research until its rights are settled for this profile. It writes a proposed analysis with `ventureAnalysis` (`src/planner/venture.ts`): which questions about actor,
sponsor and project the source answers, which it leaves open, and what QA should try. It has no identity in StudioOS, no
customer data and nothing to publish with, and `profiles.ts` fixes those bounds in code. The inference gateway still
refuses the specialty `venture_workflow`, because no model has been measured on it.

`src/planner/profiles.ts` validates this file at load and refuses a reviewer or reader with write access.
