/**
 * Builds the manifest of one commit. Classification is recomputed for every
 * path on every build; only the facts of unchanged blobs are carried over, and
 * those depend on nothing but the blob and the policy. An incremental build is
 * therefore equal to a clean one by construction, and tests hold it to that.
 */
import type { BlobId, CommitSha, EvidenceRef, Gate, Manifest, ManifestEntry, PathStatus } from './contract.ts';
import { MANIFEST_SCHEMA } from './contract.ts';
import { contentExclusion, languageOf, pathExclusion } from './admission.ts';
import { AxalError, digestOf, sha256 } from '#shared';
import { isFullSha } from './canonical.ts';
import type { ReadOnlyGit, TreeEntry } from './git.ts';
import { policyDigest, type MirrorPolicy } from './policy.ts';

export const STATUSES: PathStatus[] = ['production', 'development-only', 'disabled', 'staged', 'preview', 'generated', 'archived', 'unknown'];

type ContentFacts = Pick<ManifestEntry, 'contentSha256' | 'exclusion'>;
export interface BuildStats { blobsRead: number; blobsReused: number }

export interface BuildOptions {
  git: ReadOnlyGit;
  policy: MirrorPolicy;
  commit: CommitSha;
  /** An earlier manifest. Ignored unless repository and policy are the same. */
  previous?: Manifest | null;
}

export async function buildManifest({ git, policy, commit, previous }: BuildOptions): Promise<{ manifest: Manifest; stats: BuildStats }> {
  if (!isFullSha(commit)) throw new AxalError('MANIFEST_NEEDS_FULL_SHA', 'manifest needs full sha');
  const policyId = policyDigest(policy);
  const tree = git.listTree(commit);
  const pathExclusions = new Map(tree.map((entry) => [entry.path, pathExclusion(entry, policy.admission)]));

  const known = new Map<BlobId, ContentFacts>();
  if (previous && previous.repository === policy.repository && previous.policyDigest === policyId) {
    for (const entry of previous.entries) {
      if (entry.contentSha256 !== null || isContentCode(entry)) known.set(entry.blob, { contentSha256: entry.contentSha256, exclusion: entry.exclusion });
    }
  }
  const wanted = new Set(tree.filter((entry) => pathExclusions.get(entry.path) === null).map((entry) => entry.id));
  const facts = new Map<BlobId, ContentFacts>();
  const unread: BlobId[] = [];
  for (const id of wanted) { const fact = known.get(id); if (fact) facts.set(id, fact); else unread.push(id); }
  const reused = facts.size;
  await git.readBlobs(unread, (id, content) => {
    const exclusion = contentExclusion(content);
    facts.set(id, { exclusion, contentSha256: exclusion ? null : sha256(content) });
  });

  const evidence = await locateEvidence(git, policy, tree, pathExclusions);
  const entries = tree.map((entry): ManifestEntry => {
    const excludedByPath = pathExclusions.get(entry.path) ?? null;
    const content = excludedByPath ? { contentSha256: null, exclusion: excludedByPath } : facts.get(entry.id)!;
    return {
      path: entry.path, mode: entry.mode, blob: entry.id, size: entry.size,
      language: languageOf(entry.path, policy.admission),
      ...classify(entry.path, policy, evidence), ...content,
    };
  });
  const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<PathStatus, number>;
  for (const entry of entries) byStatus[entry.status] += 1;
  const admitted = entries.filter((entry) => entry.contentSha256 !== null).length;
  const body = {
    schemaVersion: MANIFEST_SCHEMA, repository: policy.repository, commit, tree: git.tree(commit),
    policyVersion: policy.version, policyDigest: policyId, entries,
    counts: { total: entries.length, admitted, excluded: entries.length - admitted, byStatus },
  };
  return { manifest: { ...body, digest: digestOf(body) }, stats: { blobsRead: unread.length, blobsReused: reused } };
}

const CONTENT_CODES = new Set(['lfs-pointer', 'binary-content', 'invalid-utf8', 'secret-content']);
const isContentCode = (entry: ManifestEntry): boolean => entry.exclusion !== null && CONTENT_CODES.has(entry.exclusion.code);

interface Evidence { refs: Map<string, EvidenceRef>; gates: Map<string, Gate> }
const needleKey = (path: string, text: string): string => `${path}\0${text}`;

/** Finds each rule's justification in the tree being classified, never in an older one. */
async function locateEvidence(git: ReadOnlyGit, policy: MirrorPolicy, tree: TreeEntry[], excluded: Map<string, unknown>): Promise<Evidence> {
  const needles = policy.rules.flatMap((rule) => rule.evidence);
  const paths = new Set([...needles.map((needle) => needle.path), policy.gateSource.path]);
  const files = tree.filter((entry) => paths.has(entry.path) && excluded.get(entry.path) === null);
  const texts = new Map<BlobId, string>();
  await git.readBlobs([...new Set(files.map((file) => file.id))], (id, content) => { texts.set(id, content.toString('utf8')); });

  const refs = new Map<string, EvidenceRef>();
  const gates = new Map<string, Gate>();
  for (const file of files) {
    const text = texts.get(file.id)!;
    for (const needle of needles) {
      if (needle.path !== file.path) continue;
      // Prose is re-wrapped often. A line break inside the sentence does not change what it says.
      const pattern = needle.text.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
      const match = new RegExp(pattern).exec(text);
      if (match) refs.set(needleKey(file.path, needle.text), { path: file.path, blob: file.id, line: lineAt(text, match.index) });
    }
    if (file.path === policy.gateSource.path) {
      let inside = false;
      text.split('\n').forEach((line, index) => {
        const header = /^\s*\[\[?([^\]]+)\]\]?/.exec(line);
        if (header) { inside = header[1]!.trim() === policy.gateSource.table; return; }
        const pair = inside ? /^\s*([A-Z][A-Z0-9_]*)\s*=\s*"([^"]*)"/.exec(line) : null;
        if (pair) gates.set(pair[1]!, { name: pair[1]!, value: pair[2]!, path: file.path, line: index + 1 });
      });
    }
  }
  return { refs, gates };
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length;

function classify(path: string, policy: MirrorPolicy, found: Evidence): Pick<ManifestEntry, 'status' | 'role' | 'provenance' | 'shipping' | 'unit' | 'rule' | 'reason' | 'evidence' | 'gates'> {
  const rule = policy.rules.find((candidate) => candidate.match.test(path));
  if (!rule) return { status: 'unknown', role: 'other', provenance: 'unknown', shipping: 'unknown', unit: null, rule: 'none', reason: 'No rule covers this path', evidence: [], gates: [] };
  const evidence = rule.evidence.map((needle) => found.refs.get(needleKey(needle.path, needle.text)));
  const absent = rule.evidence.filter((_, index) => !evidence[index]);
  const present = evidence.filter((ref) => ref !== undefined);
  if (absent.length) {
    return {
      status: 'unknown', role: rule.role, provenance: rule.provenance ?? 'authored', shipping: 'unknown', unit: rule.unit ?? null, rule: rule.id,
      reason: `Evidence for "${rule.status}" is no longer in ${[...new Set(absent.map((needle) => needle.path))].join(', ')}`, evidence: present, gates: [],
    };
  }
  return {
    status: rule.status, role: rule.role, provenance: rule.provenance ?? 'authored', shipping: rule.shipping ?? 'none', unit: rule.unit ?? null,
    rule: rule.id, reason: rule.reason, evidence: present,
    gates: (rule.gates ?? []).flatMap((name) => found.gates.get(name) ?? []),
  };
}

/** Throws unless the manifest is complete, unaltered and about the expected repository. */
export function verifyManifest(manifest: Manifest, expected?: { repository?: string; commit?: CommitSha; policyDigest?: string }): void {
  if (manifest.schemaVersion !== MANIFEST_SCHEMA) throw new AxalError('MANIFEST_SCHEMA_UNSUPPORTED', 'manifest schema unsupported');
  const { digest, ...body } = manifest;
  if (digestOf(body) !== digest) throw new AxalError('MANIFEST_DIGEST_MISMATCH', 'manifest digest mismatch');
  if (!isFullSha(manifest.commit)) throw new AxalError('MANIFEST_COMMIT_INVALID', 'manifest commit invalid');
  if (expected?.repository !== undefined && manifest.repository !== expected.repository) throw new AxalError('MANIFEST_WRONG_REPOSITORY', 'manifest wrong repository');
  if (expected?.commit !== undefined && manifest.commit !== expected.commit) throw new AxalError('MANIFEST_WRONG_COMMIT', 'manifest wrong commit');
  if (expected?.policyDigest !== undefined && manifest.policyDigest !== expected.policyDigest) throw new AxalError('MANIFEST_STALE_POLICY', 'manifest stale policy');
}
