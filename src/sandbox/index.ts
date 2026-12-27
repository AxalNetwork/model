/** Isolated execution (#16). Read sandbox/README.md first, above all its limitations. */
export * from './contract.ts';
export { readTests } from './tests.ts';
export { checkInventory, inventoryDigest, isJudgment, JUDGE_COMMAND, judgeAnswers, judgmentProblem, modulesOf, type ExportCase, type JudgeCase, type JudgeInventory, type Judgment, type JudgmentProblem, type ProgramCase } from './judge.ts';
export { isWorkspacePath, manifestOf, snapshotOf } from './tree.ts';
export { DependencyCache, ToolchainStore, type Toolchain } from './store.ts';
export { verifyIsolation, type Isolation, type IsolationReport } from './isolation.ts';
export * from './executor.ts';
