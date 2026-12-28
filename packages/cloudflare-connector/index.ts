/** The reusable, read-only Cloudflare connector. Start with docs/architecture.md. Everything from here on is portable; see host/ for this repository.
 * Reads of security records are in host-only.ts, an entry point of its own. */
export * from './architecture/types.ts';
export { createRegistry, inputSchemaOf, isReadGroup, operationProblem, outputSchemaOf, type Registry } from './architecture/define.ts';
export { coreOperations, unsupported } from './architecture/operations.ts';
/** Types only. The values are in host-only.ts. */
export type { HostAnswer, HostReader } from './architecture/host-records.ts';
export { createConnector, DEFAULT_LIMITS, type ConnectorOptions, type Limits, type Retry } from './architecture/connector.ts';
export { assertSeparated, describeRead, OUTSIDE, parseProfile } from './security/profile.ts';
export { CHECK_FAILURES, checkFailure, CredentialHost, manifestDigest, signManifest, verifyToken, type CheckFailure, type CredentialAttention, type CredentialHostOptions, type CredentialManifest, type LeaseView, type PermissionEvidence, type PermissionEvidencePort, type SecretStore, type SignedManifest } from './security/credentials.ts';
export { commandVault, type CommandVaultOptions } from './security/vault.ts';
export { credentialBinding, RequestQuota, type QuotaScope, type QuotaView } from './security/quota.ts';
export { parseRatePolicy, RATE_DEFAULTS, RATE_WINDOW_MS, ratePolicyDigest, type RatePolicy } from './security/policy.ts';
export { changeRatePolicy, MemoryCredentialState, MemoryRate, SharedState, type CredentialState, type RateView } from './security/rate.ts';
export { createHttpTransport } from './transport/http.ts';
export { nodeIdOf, readInventory, reconcile, staleSources, type Conflict, type CoverageGap, type Gap, type Intended, type Inventory, type InventoryEdge, type InventoryNode, type InventorySource } from './inventory/inventory.ts';
export { compareInventories, impactOf, reconcileBindings, unreferenced, type BindingState, type Doubt, type Impact, type IntendedBinding, type InventoryDifference, type NodeChange, type Unreferenced } from './inventory/relations.ts';
export { callTool, functionTools, localSystemRule, runFunctionCall, TASKS, toolName, toolPin, toolPins, toolsOf, type FunctionTool, type Task, type Tool, type ToolChoice, type ToolPins, type ToolResult } from './mcp/tools.ts';
export type { DiscoveryLimits } from './mcp/discovery.ts';
export { PROFILE_SELECTOR, selectTools, type Intent, type ProfileOptions, type ToolProfile } from './mcp/profile.ts';
export { McpSession, type McpOptions } from './mcp/server.ts';
export { serveStdio, type StdioOptions, type StdioReport } from './mcp/stdio.ts';
