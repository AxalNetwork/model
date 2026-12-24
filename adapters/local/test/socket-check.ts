/** Child process: talks to a real server over a Unix socket and prints what happened. */
import { createServer } from 'node:http';
import { json, localTransport } from '../http.ts';

const socketPath = process.argv[2]!;
let serverSawClose = false;
const server = createServer((req, res) => {
  if (req.url === '/ok') res.end(JSON.stringify({ ok: true, host: req.headers.host }));
  else if (req.url === '/slow') { res.write('{'); res.on('close', () => { serverSawClose = true; }); }
  else if (req.url === '/redirect') { res.statusCode = 302; res.setHeader('location', 'http://example.com/'); res.end(); }
  else { res.write('{'); setTimeout(() => res.destroy(), 20); }
});
await new Promise<void>((r) => server.listen(socketPath, r));
const signal = new AbortController().signal;
const code = async (transport: ReturnType<typeof localTransport>, path: string, s = signal): Promise<string> => { try { await json(transport, { method: 'GET', path, signal: s }); return 'no error'; } catch (e) { return (e as { code: string }).code; } };
const transport = localTransport({ socketPath });
const answer = await json(transport, { method: 'GET', path: '/ok', signal });
const cancelled = await code(transport, '/slow', AbortSignal.timeout(100));
await new Promise((r) => setTimeout(r, 50));
const out = { answer, cancelled, serverSawClose, redirect: await code(transport, '/redirect'), dropped: await code(transport, '/drop'), absent: await code(localTransport({ socketPath: `${socketPath}.absent` }), '/ok') };
server.closeAllConnections();
server.close();
console.log(JSON.stringify(out));
