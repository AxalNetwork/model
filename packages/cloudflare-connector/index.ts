/** The reusable, read-only Cloudflare connector. Start with docs/architecture.md. */
export * from './architecture/types.ts';
export { createRegistry, inputSchemaOf, isReadGroup, operationProblem, outputSchemaOf, type Registry } from './architecture/define.ts';
export { coreOperations, unsupported } from './architecture/operations.ts';
export { createConnector, DEFAULT_LIMITS, type ConnectorOptions, type Limits } from './architecture/connector.ts';
export { assertSeparated, describeRead, OUTSIDE, parseProfile } from './security/profile.ts';
export { classifyCloudflare, engineAuthorization, resourceOf, type Approval, type EnginePortOptions } from './security/engine-port.ts';
export { createHttpTransport } from './transport/http.ts';
export { readInventory, reconcile, type Conflict, type Gap, type Intended, type Inventory, type InventoryEdge, type InventoryNode, type InventorySource } from './inventory/inventory.ts';
