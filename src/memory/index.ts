/** Everything other modules may use from memory. */
export { ACTIVATE, ADMIT, RESOLVE, type Bundle, type Trust } from './admission.ts';
export { MEMORY_CODES, type MemoryCode } from './error.ts';
export { ExperienceStore, type ExperienceOptions, type ForgetReceipt, type LessonState, type Staged, type Tombstone } from './experience.ts';
export { buildGeneration, GenerationStore, type Generation, type GenerationManifest, type GenerationOptions } from './generations.ts';
export { HoldoutGuard, holdoutFile, type HoldoutFile, type SealedCase } from './holdout.ts';
export { boundGuard, holdoutPort, holdoutQuestion, type BoundGuardOptions, type HoldoutAnswer, type HoldoutCheck, type HoldoutPort, type HoldoutQuery, type HoldoutReceipt, type HoldoutScope } from './holdout-port.ts';
export { LESSON_KINDS, lessonSubject, sealLesson, type Lesson, type LessonDraft, type LessonKind } from './lesson.ts';
export { type ChangeState, type CodeState, type Found, type Query, type StaleReason, type Unchecked } from './lookup.ts';
export { Memory, STORES, type MemoryOptions, type Role, type StoreName } from './stores.ts';
export { changeStates, symbolDigests, type ChangeFacts, type SymbolGraph } from './code-state.ts';
export { signedMemory, type SignedMemoryOptions } from './signed-memory.ts';
export { ReviewProofs, signedTrust, withdrawalOf, type Authority, type SignedTrustOptions } from './signed.ts';

export { FeedbackStore, type FeedbackAttempt, type FeedbackOptions } from './feedback.ts';
export { EMPTY_FEEDBACK, FEEDBACK_VERSION, feedbackLink, feedbackSubject, parseFeedback, type FeedbackEvent, type FeedbackHead, type OutcomeLabel, type Proposal, type Quality } from './feedback-event.ts';
export type { CandidateManifest, CandidateMaterial, FeedbackMetrics } from './feedback-report.ts';
