/** Everything other modules may use from the graph. */
export * from './contract.ts';
export { buildGraph, INDEXER_VERSION, type BuildOptions, type BuildStats } from './build.ts';
export { STUDIOOS_CONVENTIONS, type Conventions } from './conventions.ts';
export { Graph } from './query.ts';
export { sqlClauses, type SqlClause } from './extract/sql.ts';
export { ANSWER_SCHEMA, answerQuestion, QUESTION_FORMS, type EngineeringAnswer, type RouteChecks, type Statement } from './answer.ts';
export { RECOMMENDATION_SCHEMA, recommendTests, type Change, type RecommendedTest, type TestRecommendation } from './recommend.ts';
