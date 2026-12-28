/** Everything other modules may use from retrieval. */
export { gatewayDriver, localModelsDriver, openAdapters, readRegistry, type AdapterEntry, type AdapterRegistry, type Adapters, type Driver, type ModelShelf } from './adapters.ts';
export { ask, needsLive, untrustedBlock, type AbstainReason, type Answer, type AskOptions, type Lead } from './ask.ts';
export { about, checkAnswer, type Checked, type CheckOptions } from './check.ts';
export { arms, compareSearch, table, type Gauge, type SearchArm, type SearchComparison, type Unavailable } from './compare.ts';
export { conflictBetween, judge, verifyClaim, type Citation, type Claim, type Conflict, type Support } from './claims.ts';
export { sourcesFromGit, type Chunking, type CodeOptions } from './code-source.ts';
export { OverlapReranker, TrigramEmbedder, type Embedder, type Judge, type Reranker } from './embed.ts';
export { diagnose, STAGES, stageTable, type Stage, type Trace } from './diagnose.ts';
export { evaluate, gives, needsOf, ratio, THRESHOLD, type Case, type CaseSet, type Need, type Ratio, type Spot } from './evaluate.ts';
export { DEFAULT_STRATEGY, find, STRATEGIES, type Candidate, type FindOptions, type FindResult, type Ranking, type Strategy } from './find.ts';
export { MODEL_BOUNDS, RERANK, rerankDigest, type Features, type ModelBounds, type ModelFault, type Moved, type Reranked, type RerankConfig } from './rerank.ts';
export { placesFor, type CodeGraph } from './graph.ts';
export { toRecords, type Origin, type RecordContext, type SourceKey } from './records.ts';
export { sourceFromIngest } from './research-source.ts';
export { ANSWER_BUDGET, EvidenceStore, type AnswerBudget, type Filter, type Hit, type Lane, type PurgeReceipt, type Reader, type SourceInput, type Where } from './store.ts';
export { syncResearch, type SyncReceipt } from './sync.ts';
export { RULES, write, type Draft, type Evidence, type WriteOptions, type WriteRequest, type Writer, type Written } from './write.ts';
export { looksLikeInstruction, terms } from './text.ts';
