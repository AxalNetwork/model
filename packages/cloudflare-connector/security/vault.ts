import { execFile } from 'node:child_process';
import { AxalError } from '../contracts.ts';
import type { SecretStore } from './credentials.ts';

export type CommandVaultOptions = {
  /** The system's own tool with a fixed path. Only the reference is added, and never a secret. */
  command: readonly [file: string, ...args: string[]];
  /** What follows the reference. */
  after?: readonly string[];
  /** The only variables that the tool gets. */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
};
export const VAULT_SERVICE = 'axal-cloudflare-connector';
const MACOS: CommandVaultOptions = { command: ['/usr/bin/security', 'find-generic-password', '-s', VAULT_SERVICE, '-a'], after: ['-w'] };
const LINUX: CommandVaultOptions = { command: ['/usr/bin/secret-tool', 'lookup', 'service', VAULT_SERVICE, 'account'] };

/**
 * Reads a secret from the vault of the operating system: Keychain on macOS, the Secret Service on Linux.
 * It never writes one. The owner stores the secret with the system's own tool. NOT QUALIFIED: it has
 * only been run against a stand-in for that tool.
 *
 * The tools get only the variables in `env`. The Keychain tool needs `HOME`, and the Secret Service tool
 * `DBUS_SESSION_BUS_ADDRESS`. The host passes them, because this package reads no environment itself.
 */
export function commandVault(options: CommandVaultOptions | 'macos' | 'linux', own: Pick<CommandVaultOptions, 'env'> = {}): SecretStore {
  const { command: [file, ...args], after = [], env = {}, timeoutMs = 10_000 } = { ...(options === 'macos' ? MACOS : options === 'linux' ? LINUX : options), ...own };
  return {
    read: (secretRef, signal) => new Promise((resolve, reject) => {
      // The message of the tool is dropped, because it can repeat what it was given.
      const failed = (): void => reject(new AxalError('CREDENTIAL_UNAVAILABLE', 'the vault did not return the secret'));
      if (!/^[a-z][a-z0-9-]{1,63}$/.test(secretRef)) return failed();
      execFile(file, [...args, secretRef, ...after], { env: { ...env }, timeout: timeoutMs, maxBuffer: 16 * 1024, shell: false, signal, encoding: 'utf8' }, (error, stdout) => {
        const secret = stdout.replace(/\r?\n$/, '');
        if (error || !/^[\x21-\x7e]{20,4096}$/.test(secret)) return failed();
        return resolve(secret);
      });
      return undefined;
    }),
  };
}
