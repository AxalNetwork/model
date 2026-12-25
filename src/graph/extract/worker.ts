/** Worker thread: parses the files it is sent and answers with facts as JSON text. */
import { parentPort } from 'node:worker_threads';
import { extract, type Extractor } from './index.ts';

parentPort!.on('message', (items: { key: string; kind: Exclude<Extractor, 'python'>; text: string }[]) => {
  parentPort!.postMessage(items.map(({ key, kind, text }) => { const { uses, ...head } = extract(kind, text); return [key, JSON.stringify(head), JSON.stringify(uses)]; }));
});
