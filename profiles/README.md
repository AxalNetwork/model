# Specialist profiles

`profiles.json` lists the 14 roles from the programme. A profile is configuration. It narrows what a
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

`src/planner/profiles.ts` validates this file at load and refuses a reviewer or reader with write access.
