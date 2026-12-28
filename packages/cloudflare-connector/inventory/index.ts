/** The inventory of what a project may see: its resources, how they depend on each other, and what is not known. */
export * from './inventory.ts';
export { bindingsOf, UNSUPPORTED_PRODUCTS, type CoverageState, type KindCoverage, type NamedBinding } from './coverage.ts';
export * from './relations.ts';
export * from './compare.ts';
export * from './changes.ts';
export { type InventoryScope, type ScopeDoubt } from './scope.ts';
