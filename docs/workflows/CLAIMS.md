# What the route map says, and what the source has

Made by the `claims` command of the [workflow map](README.md). Do not edit it by hand.

Source at `d442e70a6d4162e7dd23ccad332da65ebe646fb1`. 266 rows of the route map were read.

The source decides. That a page is served does not prove that everything the row describes is in it.

| The document says | agrees | built-since | partly-served | not-served | still-served | planned | not-settled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| CURRENT | 25 | 0 | 0 | 0 | 0 | 0 | 14 |
| DONE | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| UPGRADE | 80 | 0 | 2 | 1 | 0 | 0 | 64 |
| RESKIN | 0 | 0 | 0 | 0 | 0 | 0 | 4 |
| PARTIAL | 2 | 0 | 0 | 0 | 0 | 0 | 1 |
| NEW | 0 | 14 | 0 | 0 | 0 | 0 | 25 |
| RETIRED | 0 | 0 | 0 | 0 | 1 | 0 | 3 |
| OUT OF SCOPE | 0 | 0 | 0 | 0 | 0 | 0 | 25 |
| (no known status) | 0 | 0 | 0 | 0 | 0 | 0 | 3 |

## Called live, and not served

- Partner Operator Canvas (UPGRADE): `/partner/operations/*` is not served. `documentation/architecture/route-map/canvases/part-4/0050-partner-operator-canvas.md`

## Called live or new, and served in part

- Research Funds Source Import Console (UPGRADE): `/research/source-imports` is served, `/research/source-imports/runs/:run` is served, `/research/source-imports/records` is served, `/research/source-imports/records/:id` is served, `/research/source-imports/columns/:source` is not served, `/research/source-imports/promote` is not served, `/research/source-imports/report` is served. `documentation/architecture/route-map/canvases/part-5/0055-research-funds-source-imports.md`
- WorkGraph (HQ) (UPGRADE): `/admin/workgraph/in-flight` is served, `/admin/platform/workgraph` is not served. `documentation/architecture/route-map/canvases/part-5/1150-hq-workgraph.md`

## Called new, and served now

- Validate · Record a session (NEW): `/validate/record` is served, `/validate/record/live` is served, `/validate/session/:id` is served. `documentation/architecture/route-map/canvases/part-3/0170-validate-record-a-session.md`
- Perks & Products (NEW): `/perks` is served. `documentation/architecture/route-map/canvases/part-4/0070-perks-products.md`
- Validate → Build plan (NEW): `/build/plan` is served, `/build/plan/progress` is served. `documentation/architecture/route-map/canvases/part-4/0140-validate-build-plan.md`
- Trust center (public) (NEW): `/trust` is served, `/trust/security` is served, `/trust/data` is served, `/trust/subprocessors` is served, `/trust/documents` is served, `/trust/disclosure` is served, `/trust/me` is served, `/admin/security/trust-center` is served. `documentation/architecture/route-map/canvases/part-4/0150-trust-center-public.md`
- Send for Signature (NEW): `/legal/send` is served. `documentation/architecture/route-map/canvases/part-4/0230-send-for-signature.md`
- Team · Authority (NEW): `/admin/team` is served, `/ic` is served. `documentation/architecture/route-map/canvases/part-4/0340-team-authority.md`
- Program access by user licence (Licences and Contracts v2 addendum L37 Programs card) (NEW): `/admin/licences/programs/holders` is served, `/admin/licences/programs/licence/:uid` is served. `documentation/architecture/route-map/canvases/part-5/0411-program-access-by-user-licence.md`
- Licences registry by family and the user licence detail (Licences and Contracts v2 addendum L36, L37, L37B) (NEW): `/admin/licences/registry/user/:uid` is served. `documentation/architecture/route-map/canvases/part-5/0412-licence-registry-by-family.md`
- Axal VC package catalogue (Licences and Contracts v2 addendum L29) (NEW): `/admin/licences/packages` is served. `documentation/architecture/route-map/canvases/part-5/0413-axal-vc-package-catalogue.md`
- Axal VC package comparison (Licences and Contracts v2 addendum L30) (NEW): `/admin/licences/packages/compare` is served. `documentation/architecture/route-map/canvases/part-5/0414-axal-vc-package-compare.md`
- HQ licence package offers (Licences and Contracts v2 addendum L31/L32) (NEW): `/admin/licences/:uid/packages/offers` is served. `documentation/architecture/route-map/canvases/part-5/0416-hq-package-offers.md`
- Event Syndication Page (NEW): `/admin/platform/event-syndication` is served, `/admin/platform/event-syndication/log` is served, `/admin/platform/event-syndication/settings` is served, `/events/:id/edit` is served, `/events/:id/manage/*` is served, `/admin/events/:id` is served, `/admin/events/review` is served. `documentation/architecture/route-map/canvases/part-5/0590-event-syndication-page.md`
- Deals (Admin) (NEW): `/admin/deals` is served, `/admin/deals/new` is served, `/admin/deals/:dealId` is served. `documentation/architecture/route-map/canvases/part-5/0730-admin-deals.md`
- Raise · Evidence share pages (NEW): `/share/evidence/:token` is served, `/raise/evidence/shared` is served, `/raise/evidence` is served. `documentation/architecture/route-map/canvases/part-5/0800-raise-evidence-share-pages.md`

## Called new, and not served: planned

- none

## Called retired, and still a page

- Pages · Founder Validate (RETIRED): `/validate` is served, `/validate/:module` is served. `documentation/architecture/route-map/canvases/part-5/0010-pages-founder-validate.md`

## Backend that a row names and this commit does not have

- LP Investor Workspace (UPGRADE): `messages.ts`
