# Every route of the StudioOS Worker

Made by the `coverage` command of the [workflow map](README.md). Do not edit it by hand.

Source: `AxalNetwork/StudioOS` at `d442e70a6d4162e7dd23ccad332da65ebe646fb1`, graph `sha256:2d3ddcc250a0cb4ebaff46ebccc522cf1a73a82943b7768d49de10845cbdb731`, router `cloudflare-worker/src/index.ts#app`.

**5037 routes were read. 582 of them have no unknown beyond what every route shares.** 8 could not be read (`PATH_CATCH_ALL`). 2 could not be read (`METHOD_COMPUTED`).

Every route shares: *a thrown error whose status is not known*; *middleware from a package, whose source is not indexed*; *no replay key was found for the writes; whether one is needed is not known*.

## By part of the platform

| Part | Routes | From a page | Browser, no page found | No browser caller | Behind a switch | Not built | Retired | Tables |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fundraising | 576 | 287 | 205 | 59 | 22 | 1 | 2 | 336 |
| investor-relationships | 135 | 72 | 39 | 23 | 0 | 0 | 1 | 180 |
| investor-matching | 165 | 104 | 31 | 30 | 0 | 0 | 0 | 154 |
| due-diligence | 247 | 126 | 82 | 28 | 9 | 0 | 2 | 228 |
| research | 511 | 203 | 247 | 60 | 1 | 0 | 0 | 324 |
| venture-management | 716 | 396 | 171 | 148 | 1 | 0 | 0 | 523 |
| fund-operations | 169 | 85 | 73 | 6 | 5 | 0 | 0 | 142 |
| teams | 217 | 75 | 13 | 8 | 121 | 0 | 0 | 169 |
| ai-workflows | 191 | 100 | 33 | 48 | 10 | 0 | 0 | 149 |
| advisors-and-partners | 479 | 183 | 247 | 32 | 17 | 0 | 0 | 267 |
| community-and-growth | 461 | 254 | 169 | 38 | 0 | 0 | 0 | 283 |
| administration | 639 | 455 | 125 | 56 | 3 | 0 | 0 | 454 |
| account-and-platform | 523 | 328 | 77 | 96 | 20 | 1 | 1 | 415 |
| unplaced | 8 | 0 | 0 | 8 | 0 | 0 | 0 | 4 |

## Routes that change something: who may ask?

Every method but `GET`. "Compared" means that a refusal tests a role, a person, a project or a sponsor. It does not mean that the test is right.

| Part | Routes | Sign-in for every request | for some | not found | Compared for every request | for some | not found | No replay key found |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fundraising | 363 | 342 | 19 | 2 | 232 | 99 | 32 | 323 |
| investor-relationships | 78 | 77 | 0 | 1 | 49 | 6 | 23 | 71 |
| investor-matching | 85 | 67 | 17 | 1 | 53 | 16 | 16 | 75 |
| due-diligence | 128 | 125 | 3 | 0 | 123 | 3 | 2 | 107 |
| research | 296 | 292 | 2 | 2 | 249 | 4 | 43 | 258 |
| venture-management | 469 | 453 | 6 | 10 | 405 | 22 | 42 | 432 |
| fund-operations | 93 | 78 | 15 | 0 | 74 | 15 | 4 | 77 |
| teams | 114 | 107 | 7 | 0 | 92 | 7 | 15 | 92 |
| ai-workflows | 99 | 93 | 5 | 1 | 74 | 5 | 20 | 85 |
| advisors-and-partners | 276 | 255 | 10 | 11 | 233 | 8 | 35 | 253 |
| community-and-growth | 266 | 241 | 19 | 6 | 192 | 19 | 55 | 242 |
| administration | 323 | 315 | 7 | 1 | 299 | 10 | 14 | 297 |
| account-and-platform | 273 | 236 | 4 | 33 | 92 | 9 | 172 | 236 |
| unplaced | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## Roles that routes name

From calls such as `requireRole(c, 'founder')`. Most routes ask for a sign-in and then compare the record, so they name no role.

| Part | founder | investor | partner | advisor | admin |
| --- | ---: | ---: | ---: | ---: | ---: |
| fundraising | 0 | 0 | 0 | 0 | 0 |
| investor-relationships | 9 | 0 | 0 | 0 | 1 |
| investor-matching | 0 | 0 | 0 | 0 | 0 |
| due-diligence | 0 | 8 | 13 | 0 | 1 |
| research | 0 | 0 | 0 | 0 | 0 |
| venture-management | 0 | 1 | 0 | 0 | 0 |
| fund-operations | 0 | 0 | 0 | 0 | 0 |
| teams | 0 | 0 | 0 | 0 | 0 |
| ai-workflows | 0 | 0 | 2 | 0 | 0 |
| advisors-and-partners | 5 | 0 | 6 | 0 | 0 |
| community-and-growth | 0 | 0 | 0 | 0 | 0 |
| administration | 0 | 0 | 0 | 0 | 0 |
| account-and-platform | 0 | 0 | 0 | 0 | 0 |
| unplaced | 0 | 0 | 0 | 0 | 0 |

## Answered as not built or retired

- `POST /api/auth/recover/kyc/start`, `vendor_unconfigured`, `cloudflare-worker/src/routes/auth_recover.ts:942`
- `POST /api/safe-issuances/:uid/send`, `send_not_wired`, `cloudflare-worker/src/routes/safe_issuances.ts:135`
- `POST /api/capital/capitalCall`, `cloudflare-worker/src/routes/capital.ts:33`
- `POST /api/deals/:id/commitments/:uid/withdraw`, `route_retired`, `cloudflare-worker/src/routes/deals.ts:1309`
- `GET /api/deals/:id/data-room`, `cloudflare-worker/src/routes/deals.ts:1193`
- `PATCH /api/legalcap/legal/docs/:id/sign`, `cloudflare-worker/src/routes/legalcap.ts:376`
- `ALL /api/messages`, `messages_retired`, `cloudflare-worker/src/index.ts:1615`
- `POST /api/trust/obligation/:key/start`, `obligation_start_retired`, `cloudflare-worker/src/routes/trust.ts:550`

## Behind a switch

| Switch | Routes |
| --- | ---: |
| `team_agents_off` | 59 |
| `agent_engine_off` | 45 |
| `round_calls_disabled` | 22 |
| `release_admin_off` | 21 |
| `disabled` | 17 |
| `preparation_mutations_disabled` | 9 |
| `custom_connectors_off` | 9 |
| `!mcpEnabled(c.env)` | 6 |
| `!apiKeysEnabled(c.env)` | 5 |
| `release_review_off` | 5 |
| `oauth_unavailable` | 2 |
| `release_sites_off` | 2 |
| `team_landing_off` | 2 |
| `swarm_read_off` | 2 |
| `admin_promotion_disabled` | 1 |
| `meet_transcripts_not_set_up` | 1 |
| `bot_unavailable` | 1 |

## Routes that change something, with neither a sign-in for every request nor a comparison (72)

This is a number for further reading, and no count of faults. Webhooks, sign-up and public forms belong here.

| Part | Routes |
| --- | ---: |
| account-and-platform | 35 |
| advisors-and-partners | 18 |
| venture-management | 8 |
| community-and-growth | 5 |
| investor-matching | 3 |
| fundraising | 1 |
| research | 1 |
| investor-relationships | 1 |

## Routes that change something for anybody who is signed in, as far as is shown (401)

Many of these change only the account of the person who asks. By part:

| Part | Routes |
| --- | ---: |
| account-and-platform | 137 |
| community-and-growth | 50 |
| research | 42 |
| venture-management | 34 |
| fundraising | 31 |
| investor-relationships | 22 |
| ai-workflows | 20 |
| advisors-and-partners | 17 |
| teams | 15 |
| administration | 14 |
| investor-matching | 13 |
| fund-operations | 4 |
| due-diligence | 2 |

## Requests of the browser app that reach no known route (18)

- `GET ${}`, `frontend/public/sw.js:258`: the URL is computed
- `POST ${}`, `frontend/src/components/advisor/PersonalAdvisor.jsx:725`: the URL is computed
- `? ${}`, `frontend/src/decks/spinout/buildDeck.js:364`: the URL is computed
- `GET /api/dashboard/stats`, `frontend/src/lib/api.js:1083`: no route at this commit matches
- `POST /api/legal/spinout/${}`, `frontend/src/lib/api.js:1320`: no route at this commit matches
- `? /api/admin/ai-agents/skills/library`, `frontend/src/lib/api/adminHqSkills.js:55`: method is computed: 2 routes share the path
- `? /api/connectors/${}/action/${}`, `frontend/src/lib/api/connectors.js:56`: method is computed: 2 routes share the path
- `POST /api/formation/cases/${}/${}`, `frontend/src/lib/api/formationCases.js:34`: an interpolated segment could name 5 routes
- `POST /api/founder/validate/sessions/${}/${}`, `frontend/src/lib/api/interviewSessions.js:72`: an interpolated segment could name 9 routes
- `POST /api/research/projects/${}/${}`, `frontend/src/lib/api/researchProjects.js:29`: an interpolated segment could name 10 routes
- `DELETE /api/research/projects/${}/${}/${}`, `frontend/src/lib/api/researchProjects.js:30`: an interpolated segment could name 7 routes
- `GET ${}`, `frontend/src/lib/deckPdf.jsx:72`: the URL is computed
- `POST /api/auth/dev/quick-login`, `frontend/src/pages/LoginPage.jsx:787`: no route at this commit matches
- `GET ${}/public/team`, `frontend/src/pages/TeamPage.jsx:37`: the URL is computed
- `GET ${}`, `frontend/src/pages/advisor/cohorts/CohortWorkspace.jsx:188`: the URL is computed
- `GET ${}`, `frontend/src/pages/deal/DealPaper.jsx:31`: the URL is computed
- `GET ${}`, `frontend/src/pages/docs/DocsLayout.jsx:109`: the URL is computed
- `GET ${}`, `frontend/src/pages/founder/sessionPlayer.js:25`: the URL is computed

## Why a row is not complete

| Reason | Routes |
| --- | ---: |
| a thrown error whose status is not known | 5037 |
| middleware from a package, whose source is not indexed | 5029 |
| no replay key was found for the writes; whether one is needed is not known | 4811 |
| an answer whose status is computed | 3477 |
| calls more than 5 steps from the handler were not followed | 1961 |
| an answer to a caught error whose status is computed | 1864 |
| the page that uses this API method was not found | 734 |
| no caller in the frontend was found | 672 |
| a write whose statement is partly built at run time | 491 |
| the request is handed to another router, whose checks were not read | 235 |
| the URL also reaches 1 later route(s), which run only if this one passes the request on | 205 |
| a unique key keeps one row for each pair, and what else a repeated request does is not known | 136 |
| a statement on a table whose name is computed | 134 |
| middleware that may or may not cover this path | 118 |
| no test imports the route file | 105 |
| functions beyond the limit of 400 were not read | 40 |
| a call whose target is not known | 2 |
| a handler from a package, whose source is not indexed | 1 |
| the URL also reaches 2 later route(s), which run only if this one passes the request on | 1 |

## Beside the routes

- 821 pages and 113 agent tools.
- 1454 tables are declared by migrations that ship. Code that ships names 1474. 108 declared tables have no code; some of them are only steps of a migration. 128 named tables are not created by those migrations, and 108 of these are created by another file, such as an archived schema.
- `cloudflare-archive-observer/wrangler.jsonc`: 1 bindings, disabled.
- `cloudflare-worker-tail/wrangler.toml`: 3 bindings, production.
- `engineering-notifications/wrangler.cloudflare-5671.jsonc`: 4 bindings, disabled.
- `engineering-notifications/wrangler.jsonc`: 12 bindings, disabled.
- `engineering-notifications/wrangler.security.jsonc`: 13 bindings, disabled.
- `engineering-notifications/wrangler.workflow-failures.jsonc`: 4 bindings, disabled.
- `engineering-slack/wrangler.jsonc`: 5 bindings, disabled.
- `workspace-engine/wrangler.toml`: 4 bindings, disabled.
- `wrangler.agent-compute.toml`: 9 bindings, preview.
- `wrangler.meeting-bot.toml`: 9 bindings, production.
- `wrangler.merge-control.toml`: 9 bindings, staged.
- `wrangler.pr-preview.toml`: 1 bindings, preview.
- `wrangler.toml`: 221 bindings, production.
- Switch `COMPUTE_ENABLED` in `wrangler.agent-compute.toml`: read in 3 place(s).
- Switch `CAPACITY_ENABLED` in `wrangler.merge-control.toml`: read in 3 place(s).
- Switch `TEAM_AGENTS_ENABLED` in `wrangler.toml`: read in 11 place(s).
- Switch `ROUND_CALLS_ENABLED` in `wrangler.toml`: read in 1 place(s).
- Switch `MEET_TRANSCRIPTS_ENABLED` in `wrangler.toml`: read in 2 place(s).
- Switch `MCP_SERVER_ENABLED` in `wrangler.toml`: read in 2 place(s).
- Switch `API_KEYS_ENABLED` in `wrangler.toml`: read in 1 place(s).
- Switch `MI_FLAG_OPENALEX` in `wrangler.toml`: no direct read was found; code can build its name.
- Switch `MI_FLAG_CROSSREF` in `wrangler.toml`: no direct read was found; code can build its name.
- Switch `MI_FLAG_ARXIV` in `wrangler.toml`: no direct read was found; code can build its name.
- Switch `MI_FLAG_WORLD_BANK` in `wrangler.toml`: no direct read was found; code can build its name.
- Switch `MI_FLAG_OECD` in `wrangler.toml`: no direct read was found; code can build its name.
- Switch `MI_FLAG_EUROSTAT` in `wrangler.toml`: no direct read was found; code can build its name.
