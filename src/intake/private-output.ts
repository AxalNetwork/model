import { IntakeError } from './canonical.ts';
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Refuses a folder that sits in any Git checkout, so private records cannot be committed by accident. */
export function privateDir(path: string): string {
  const full = resolve(path);
  let at = full;
  while (!existsSync(at)) at = dirname(at);
  for (let d = realpathSync(at); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) throw new IntakeError('private output must be outside every Git checkout');
    if (d === dirname(d)) break;
  }
  mkdirSync(full, { recursive: true, mode: 0o700 });
  chmodSync(full, 0o700);
  return full;
}

/** Written whole or not at all, readable by the owner only. */
export function writePrivate(dir: string, name: string, value: unknown): void {
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, name));
}
