/**
 * Classification policy for AxalNetwork/StudioOS. Plain data, first match wins.
 *
 * Each rule names the text that justifies it. At build time the text must
 * still be present at the pinned commit; when it is gone the paths fall to
 * `unknown` instead of inheriting a claim that research once made. Bump
 * `version` with any edit: the digest of the policy is part of every manifest.
 */
import type { PathRole, PathStatus, Shipping } from './contract.ts';
import type { AdmissionPolicy } from './admission.ts';
import { digestOf } from '#shared';

export interface EvidenceNeedle { path: string; text: string }

export interface Rule {
  id: string;
  match: RegExp;
  status: PathStatus;
  role: PathRole;
  provenance?: 'authored' | 'generated' | 'vendored' | 'unknown';
  shipping?: Shipping;
  unit?: string;
  reason: string;
  /** All must be present at the commit. */
  evidence: EvidenceNeedle[];
  /** Variables in `env.production.vars` that limit this code when it runs. */
  gates?: string[];
}

export interface MirrorPolicy {
  version: string;
  repository: string;
  url: string;
  /** Null asks the remote which branch is the default. */
  branch: string | null;
  admission: AdmissionPolicy;
  gateSource: { path: string; table: string };
  rules: Rule[];
}

const CLAUDE = 'CLAUDE.md';
const says = (path: string, text: string): EvidenceNeedle => ({ path, text });
const PRODUCTION_API = says(CLAUDE, '**The Cloudflare Worker is the production API at `axal.vc`.**');
const PRODUCTION_SPA = says(CLAUDE, '**The Worker serves the frontend on both hosts.**');
const ENTRY = says('wrangler.toml', 'main = "cloudflare-worker/src/index.ts"');

export const STUDIOOS_POLICY: MirrorPolicy = {
  version: 'studioos/2',
  repository: 'AxalNetwork/StudioOS',
  url: 'https://github.com/AxalNetwork/StudioOS',
  branch: null,
  admission: {
    maxBytes: 4 * 1024 * 1024,
    languages: {
      '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
      '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'jsx',
      '.py': 'python', '.sql': 'sql', '.md': 'markdown', '.json': 'json', '.jsonc': 'jsonc',
      '.toml': 'toml', '.yml': 'yaml', '.yaml': 'yaml', '.css': 'css', '.sh': 'shell', '.html': 'html',
      '.gitignore': 'text', '.gitattributes': 'text', Dockerfile: 'dockerfile', CODEOWNERS: 'text',
    },
    privatePaths: [/^data\/file_storage\//, /^attached_assets\//, /^users\//],
    generatedPaths: [
      /^docs\//, /^spin-out-lab-pipeline\//, /^design\/(canvases|incoming)\//,
      /(^|\/)(package-lock\.json|uv\.lock|yarn\.lock|pnpm-lock\.yaml)$/,
      /^cloudflare-worker\/src\/routes\/_registry\.ts$/, /\.generated\.(js|ts)$/,
    ],
  },
  gateSource: { path: 'wrangler.toml', table: 'env.production.vars' },
  rules: [
    { id: 'folder-doc', match: /^(?!cloudflare-worker\/src\/templates\/)(?!documentation\/audits\/)(?!spin-out-lab-pipeline\/)(?!design\/)(?!brandtemplates\/)(.+\/)README\.md$/, status: 'development-only', role: 'documentation', shipping: 'none', reason: 'Folder documentation', evidence: [] },
    { id: 'spa-build', match: /^docs\//, status: 'generated', role: 'asset', provenance: 'generated', shipping: 'automatic', unit: 'studioos', reason: 'Built SPA bundle; its source is frontend/', evidence: [says('.gitignore', '/docs/')] },
    { id: 'generated-module', match: /^(cloudflare-worker\/src\/routes\/_registry\.ts|frontend\/src\/lib\/apiModules\.generated\.js|cloudflare-worker\/src\/services\/agents\/skillLibrary\.generated\.ts)$/, status: 'generated', role: 'source', provenance: 'generated', shipping: 'automatic', unit: 'studioos', reason: 'Written by scripts/build-generated.mjs before each build; must not be committed', evidence: [says(CLAUDE, '**Never commit a generated module**')] },
    { id: 'lockfile', match: /(^|\/)(package-lock\.json|uv\.lock)$/, status: 'generated', role: 'config', provenance: 'generated', reason: 'Lockfile written by a package manager', evidence: [] },
    { id: 'staged-workflow', match: /^\.github\/staged-workflows\//, status: 'staged', role: 'ci', shipping: 'none', reason: 'GitHub loads only .github/workflows; a file here cannot run', evidence: [says('.github/staged-workflows/README.md', 'is **disabled by where it is**')] },
    { id: 'workflow', match: /^\.github\/workflows\//, status: 'development-only', role: 'ci', unit: 'github-actions', reason: 'Runs on GitHub Actions; never served by a Worker', evidence: [] },
    { id: 'github-config', match: /^\.github\//, status: 'development-only', role: 'config', unit: 'github', reason: 'Repository configuration', evidence: [] },
    { id: 'agent-tooling', match: /^\.(claude|agents|cursor)\//, status: 'development-only', role: 'tooling', reason: 'Instructions and settings for coding agents', evidence: [] },

    { id: 'worker-test', match: /^cloudflare-worker\/test\//, status: 'development-only', role: 'test', reason: 'Tests of the production Worker', evidence: [] },
    { id: 'frontend-test', match: /^frontend\/tests?\//, status: 'development-only', role: 'test', reason: 'Tests of the SPA and of repository layout', evidence: [] },
    { id: 'root-test', match: /^tests\//, status: 'development-only', role: 'test', reason: 'Python and end-to-end tests', evidence: [] },
    { id: 'colocated-test', match: /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$/, status: 'development-only', role: 'test', reason: 'Test by path convention', evidence: [] },

    { id: 'sql-historical', match: /^cloudflare-worker\/sql\/historical\//, status: 'archived', role: 'migration', shipping: 'none', reason: 'Legacy one-off scripts; nothing builds from them', evidence: [says('cloudflare-worker/sql/README.md', 'Legacy one-off schema scripts, kept for archaeology only')] },
    { id: 'sql-forward-fix', match: /^cloudflare-worker\/sql\/forward-fixes\//, status: 'staged', role: 'migration', shipping: 'manual', unit: 'studioos-db', reason: 'Rehearsed fix; nothing applies it on deploy', evidence: [says('cloudflare-worker/sql/README.md', 'Not migrations: nothing applies them on deploy')] },
    { id: 'sql-migration', match: /^cloudflare-worker\/sql\/migrations\/[^/]+\.sql$/, status: 'production', role: 'migration', shipping: 'automatic', unit: 'studioos-db', reason: 'Applied by the production deploy when pending; the file alone does not prove it was applied', evidence: [says(CLAUDE, '**D1 schema changes go in `cloudflare-worker/sql/`**')] },
    { id: 'sql-baseline', match: /^cloudflare-worker\/sql\/schema_baseline\.sql$/, status: 'development-only', role: 'migration', shipping: 'none', reason: 'Bootstraps a fresh database; not applied to production', evidence: [says('cloudflare-worker/sql/README.md', 'The production-derived schema for bootstrapping a fresh database')] },
    { id: 'worker-agents', match: /^cloudflare-worker\/src\/agents\/.*\.ts$/, status: 'production', role: 'source', shipping: 'automatic', unit: 'studioos', reason: 'Shipped with the production Worker; the engine variable decides whether it admits runs', evidence: [PRODUCTION_API, ENTRY], gates: ['AGENT_ENGINE', 'AGENT_AUTONOMY', 'AGENT_RUNTIME'] },
    { id: 'worker-mcp', match: /^cloudflare-worker\/src\/mcp\/.*\.ts$/, status: 'production', role: 'source', shipping: 'automatic', unit: 'studioos', reason: 'Shipped with the production Worker', evidence: [PRODUCTION_API, ENTRY], gates: ['MCP_SERVER_ENABLED'] },
    { id: 'worker-src', match: /^cloudflare-worker\/(src|ai-workers)\//, status: 'production', role: 'source', shipping: 'automatic', unit: 'studioos', reason: 'Production Worker source; bundled when reachable from the entry point', evidence: [PRODUCTION_API, ENTRY] },
    { id: 'worker-tooling', match: /^cloudflare-worker\/scripts\//, status: 'development-only', role: 'tooling', reason: 'Command-line checks for the Worker', evidence: [] },
    { id: 'worker-config', match: /^cloudflare-worker\/[^/]+$/, status: 'development-only', role: 'config', reason: 'Package and compiler settings used at build time', evidence: [] },

    { id: 'frontend-src', match: /^frontend\/(src\/|index\.html$)/, status: 'production', role: 'source', shipping: 'automatic', unit: 'studioos', reason: 'SPA source; bundled into docs/ and served by the Worker when reachable from the entry', evidence: [PRODUCTION_SPA] },
    { id: 'frontend-public', match: /^frontend\/public\//, status: 'production', role: 'asset', shipping: 'automatic', unit: 'studioos', reason: 'Copied into the SPA build and served as is', evidence: [PRODUCTION_SPA] },
    { id: 'frontend-config', match: /^frontend\/[^/]+$/, status: 'development-only', role: 'config', reason: 'Build and test settings of the SPA', evidence: [] },

    { id: 'fastapi', match: /^backend\//, status: 'development-only', role: 'source', shipping: 'none', unit: 'fastapi-dev', reason: 'Replit development server; never deployed', evidence: [says(CLAUDE, '**The FastAPI in `backend/` is Replit-dev-only.**')] },

    { id: 'meeting-bot', match: /^(meeting-bot\/|wrangler\.meeting-bot\.toml$)/, status: 'production', role: 'source', shipping: 'gated', unit: 'studioos-meeting-bot', reason: 'Own Worker and container; ships only while MEETING_BOT_DEPLOY_ENABLED is true, which source cannot show', evidence: [says(CLAUDE, 'deployed as its own Worker and Cloudflare Container'), says('.github/workflows/meeting-bot-deploy.yml', "vars.MEETING_BOT_DEPLOY_ENABLED == 'true'")], gates: ['MEETING_BOT'] },
    { id: 'merge-control', match: /^(merge-control\/|wrangler\.merge-control\.toml$)/, status: 'staged', role: 'source', shipping: 'gated', unit: 'studioos-merge-control', reason: 'First deployment is by hand and later ones wait for MERGE_CONTROL_DEPLOY_ENABLED; source cannot show either', evidence: [says(CLAUDE, 'only while `MERGE_CONTROL_DEPLOY_ENABLED` is `true`')] },
    { id: 'worker-tail', match: /^cloudflare-worker-tail\//, status: 'production', role: 'source', shipping: 'manual', unit: 'studioos-tail', reason: 'Log archive Worker; shipped by a manual command, so main can be ahead of it', evidence: [says(CLAUDE, 'No workflow deploys it: the header of its `wrangler.toml` gives the manual `wrangler deploy`')] },
    { id: 'archive-observer', match: /^cloudflare-archive-observer\//, status: 'disabled', role: 'source', shipping: 'gated', unit: 'studioos-archive-observer-disabled', reason: 'Disabled candidate', evidence: [says(CLAUDE, 'Disabled candidate (D5676)')] },
    { id: 'agent-compute', match: /^(agent-compute\/|wrangler\.agent-compute\.toml$)/, status: 'preview', role: 'source', shipping: 'preview', unit: 'agent-compute', reason: 'Compute host with no production deployment; only an owner-gated preview', evidence: [says(CLAUDE, 'Staged compute host (D4557), no production deployment')] },
    { id: 'workspace-engine', match: /^workspace-engine\//, status: 'disabled', role: 'source', shipping: 'none', unit: 'workspace-engine', reason: 'Disabled coding-workspace candidate; no workflow deploys it', evidence: [says(CLAUDE, 'Disabled coding-workspace candidate (D5566). No workflow deploys it')] },
    { id: 'engineering-notifications', match: /^engineering-notifications\//, status: 'disabled', role: 'source', shipping: 'none', unit: 'engineering-notifications', reason: 'Inactive Worker proposal; CI scripts may still import single modules', evidence: [says(CLAUDE, 'Inactive Worker proposal (D5664)')] },
    { id: 'engineering-slack', match: /^engineering-slack\//, status: 'disabled', role: 'source', shipping: 'none', unit: 'engineering-slack', reason: 'Inactive Worker proposal', evidence: [says(CLAUDE, 'Inactive Worker proposal (D5665)')] },

    { id: 'pr-preview', match: /^(scripts\/pr-preview-worker\.mjs|wrangler\.pr-preview\.toml)$/, status: 'preview', role: 'source', shipping: 'preview', unit: 'studioos-pr', reason: 'Serves one pull request build, with no bindings', evidence: [says(CLAUDE, '`scripts/pr-preview-worker.mjs` serves each pull request')] },
    { id: 'scripts', match: /^scripts\//, status: 'development-only', role: 'tooling', reason: 'Build, guard and CI scripts', evidence: [says(CLAUDE, 'Build, guard and CI scripts')] },
    { id: 'infra', match: /^infra\//, status: 'development-only', role: 'config', shipping: 'none', reason: 'Records of resources made elsewhere; nothing here is built or served', evidence: [says(CLAUDE, 'nothing here is built or served')] },
    { id: 'agent-manifests', match: /^agents\//, status: 'development-only', role: 'config', reason: 'Agent declarations; holds no code that runs', evidence: [says(CLAUDE, '`agents/` (the agent manifests,')] },
    { id: 'production-config', match: /^wrangler\.toml$/, status: 'production', role: 'config', shipping: 'automatic', unit: 'studioos', reason: 'Configuration of the production Worker', evidence: [ENTRY] },

    { id: 'spin-out-lab', match: /^spin-out-lab-pipeline\//, status: 'generated', role: 'design', provenance: 'generated', shipping: 'none', reason: 'Generated design canvases, never built or served', evidence: [says(CLAUDE, '`spin-out-lab-pipeline/` (generated Spin-Out Lab design canvases,')] },
    { id: 'design-export', match: /^design\/(canvases|incoming)\//, status: 'generated', role: 'design', provenance: 'generated', shipping: 'none', reason: 'Exports of a design tool', evidence: [says('.gitattributes', 'design/incoming/**        linguist-generated=true')] },
    { id: 'design', match: /^design\//, status: 'development-only', role: 'design', shipping: 'none', reason: 'Design sources; nothing here is built, bundled or served', evidence: [says('design/README.md', 'Nothing here is built, bundled or served.')] },
    { id: 'brand-templates', match: /^brandtemplates\//, status: 'development-only', role: 'design', shipping: 'none', provenance: 'vendored', reason: 'Uploaded design projects that the landing templates were recreated from; no code loads them', evidence: [says('documentation/architecture/decisions/D8436.md', '`brandtemplates/` and `spin-out-lab-pipeline/`, which appear in code only in comments'), says('cloudflare-worker/src/services/landingTemplates.ts', 'which real upload under')] },
    { id: 'attached-assets', match: /^attached_assets\//, status: 'archived', role: 'design', shipping: 'none', provenance: 'unknown', reason: 'Supplied design specifications, PDFs and legal templates', evidence: [says(CLAUDE, 'Design specs, methodology PDFs, legal templates')] },
    { id: 'handoff', match: /^handoff\//, status: 'archived', role: 'documentation', shipping: 'none', reason: 'Dated session handoff', evidence: [] },
    { id: 'audit', match: /^documentation\/audits\//, status: 'archived', role: 'documentation', shipping: 'none', reason: 'Dated snapshot, true as of its date and not maintained', evidence: [says(CLAUDE, 'dated snapshots under `documentation/audits/`')] },
    { id: 'documentation', match: /^documentation\//, status: 'development-only', role: 'documentation', shipping: 'none', reason: 'Hand-written document', evidence: [says(CLAUDE, '**Every hand-written document.**')] },
    { id: 'reference-data', match: /^data\//, status: 'development-only', role: 'data', shipping: 'none', reason: 'Committed data used by offline importers', evidence: [says('data/README.md', 'or by its offline importers')] },
    { id: 'root-document', match: /^[^/]+\.md$|^LICENSE$/, status: 'development-only', role: 'documentation', shipping: 'none', reason: 'Root document', evidence: [] },
    { id: 'root-config', match: /^(package\.json|pyproject\.toml|requirements\.txt|eslint\.config\.mjs|playwright\.config\.ts|ventures\.json|\.git[^/]*|\.semgrepignore|\.replit|\.python-version|\.env\.example|(build|run)-deploy\.sh)$/, status: 'development-only', role: 'config', reason: 'Tooling configuration at the repository root', evidence: [] },
  ],
};

/** Digest of everything that decides a classification or an admission. */
export function policyDigest(policy: MirrorPolicy): string {
  const plain = (value: unknown): unknown => value instanceof RegExp ? { regexp: value.source, flags: value.flags }
    : Array.isArray(value) ? value.map(plain)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, plain(v)]))
        : value;
  return digestOf(plain(policy));
}
