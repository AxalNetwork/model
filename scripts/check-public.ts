/** Refuses credentials, private links and private file types in anything Git would publish. */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { scanText } from '../packages/engineering-contracts/src/public-data.ts';

const root = new URL('../', import.meta.url);
const MAX_BYTES = 1024 * 1024;
const FORBIDDEN = /(?:^|\/)(?:private|research|weights|models|backups)\/|(?:^|\/)\.env(?!\.example$)|\.(?:sqlite3?|db|safetensors|gguf|npz|npy|pt|pth|bin|onnx|pem|key|p12|pfx|docx|pptx|xlsx|pdf)$/;
/** Source folders that share a name with an ignored private folder. */
const ALLOWED = /^(?:src\/research|bench\/models)\//;
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const problems: string[] = [];
for (const name of files) {
  const stat = lstatSync(new URL(name, root), { throwIfNoEntry: false });
  if (!stat) continue; // deleted in the working tree
  if (stat.isSymbolicLink()) { problems.push(`${name}: symbolic links are not published`); continue; }
  if (FORBIDDEN.test(ALLOWED.test(name) ? name.replace(ALLOWED, '') : name)) problems.push(`${name}: this path or file type is private`);
  if (stat.size > MAX_BYTES) problems.push(`${name}: larger than ${MAX_BYTES} bytes`);
  else readFileSync(new URL(name, root), 'utf8').split('\n').forEach((line, i) => { for (const issue of scanText(line)) problems.push(`${name}:${i + 1}: ${issue.message}`); });
}
for (const p of problems) console.error(p);
console.log(`${files.length} files scanned, ${problems.length} problems`);
if (problems.length) process.exit(1);
