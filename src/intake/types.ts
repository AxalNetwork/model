/** Six separate decisions. `retrieval` is the use behind RAG: showing a span to a reader or a model. */
export const USES = ['storage', 'indexing', 'retrieval', 'commercial_use', 'training', 'redistribution'] as const;
export type Use = (typeof USES)[number];

export type RowRef = { tab: string; row: number };

export type RegisterRow = {
  ref: RowRef;
  entryId: string;
  locator: string;
  title: string;
  revision: string;
  status: string;
  supersededBy: string;
  /** Digest of the approved columns only. An adjudication is bound to it. */
  rowDigest: string;
};

/** What Drive (or another origin) said about a file, captured independently of the register. */
export type Observation = {
  locator: string;
  revision: string;
  /** Accepted as another name for the revision, because registers often record only a time. */
  modifiedTime?: string;
  contentDigest?: string;
  mimeType: string;
  /** Folder ids from the immediate parent up to the root. */
  parents: string[];
  isShortcut: boolean;
  trashed: boolean;
  capturedAt: string;
};

export type RightsDecision = {
  id: string;
  sourceKey: string;
  /** The exact revision that was reviewed. A new revision needs a new decision. */
  revision: string;
  use: Use;
  verdict: 'allow' | 'deny';
  purpose: string;
  evidence: string[];
  preparedBy: string;
  reviewer: string;
  decidedAt: string;
  expiresAt: string;
};

export type Adjudication = {
  resourceRow: string;
  evidenceRow: string;
  verdict: 'accept' | 'reject';
  preparedBy: string;
  reviewer: string;
  evidence: string[];
  decidedAt: string;
};

export type Revocation = {
  seq: number;
  sourceKey: string;
  /** Copies with the same bytes are blocked too, but only if this is given. Without it, only `sourceKey` is. */
  contentDigest?: string;
  uses: Use[] | 'all';
  reason: string;
  actor: string;
  at: string;
};
