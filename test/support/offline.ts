/**
 * Preloaded before every test (see the test script). Any attempt to open a socket or resolve a name
 * in this process throws, so a test cannot depend on the network by accident. Child processes are not
 * covered here; CI also runs the suite in a network namespace without interfaces.
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const blocked = (): never => { throw Object.assign(new Error('NETWORK_DISABLED: tests run offline'), { code: 'NETWORK_DISABLED' }); };
net.Socket.prototype.connect = blocked;
net.Server.prototype.listen = blocked;
dgram.Socket.prototype.send = blocked;
dgram.Socket.prototype.connect = blocked;
for (const target of [dns, dns.promises] as unknown as Record<string, unknown>[]) {
  for (const name of Object.keys(target)) if (/^(?:lookup|resolve|reverse)/.test(name)) target[name] = blocked;
}
globalThis.fetch = async () => blocked();
syncBuiltinESMExports();
