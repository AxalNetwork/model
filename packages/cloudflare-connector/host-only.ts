/**
 * For trusted host code, never for a client or a model: security records and the check of what a host
 * still lacks. It is an entry point of its own, so an application that imports the connector does not
 * get these by accident.
 */
export { createHostRegistry } from './architecture/define.ts';
export { hostOperations } from './architecture/host-operations.ts';
export { HostRecords, type HostAnswer, type HostReader } from './architecture/host-records.ts';
export { createHostReader } from './architecture/connector.ts';
export { preflight, type Preflight } from './architecture/preflight.ts';
