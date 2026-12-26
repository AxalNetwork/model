/** Chooses an extractor from the path and language. The choice is part of the cache key. */
import type { FileFacts } from '../facts.ts';
import { extractPackageJson, extractTsconfig, extractWorkflow, extractWranglerJson, extractWranglerToml } from './config.ts';
import { extractMarkdown } from './markdown.ts';
import { extractSql } from './sql.ts';
import { extractTypeScript } from './typescript.ts';

export type Extractor = 'typescript' | 'tsx' | 'javascript' | 'jsx' | 'python' | 'sql' | 'markdown' | 'decisions' | 'wrangler-toml' | 'wrangler-json' | 'package-json' | 'tsconfig' | 'workflow';

export function extractorFor(path: string, language: string | null): Extractor | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (language === 'typescript' || language === 'tsx' || language === 'javascript' || language === 'jsx' || language === 'python' || language === 'sql') return language;
  if (language === 'markdown') return /(?:^|\/)DECISIONS\.md$|\/decisions\/D\d+[^/]*\.md$/.test(path) ? 'decisions' : 'markdown';
  if (/^wrangler(?:\.[\w-]+)*\.toml$/.test(name)) return 'wrangler-toml';
  if (/^wrangler(?:\.[\w-]+)*\.jsonc?$/.test(name)) return 'wrangler-json';
  if (name === 'package.json') return 'package-json';
  if (/^tsconfig(?:\.[\w-]+)*\.json$/.test(name)) return 'tsconfig';
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) ? 'workflow' : null;
}

/** Everything but Python, which is parsed in batches by another process. */
export function extract(kind: Exclude<Extractor, 'python'>, text: string): FileFacts {
  switch (kind) {
    case 'sql': return extractSql(text);
    case 'markdown': case 'decisions': return extractMarkdown(text, kind === 'decisions');
    case 'wrangler-toml': return extractWranglerToml(text);
    case 'wrangler-json': return extractWranglerJson(text);
    case 'package-json': return extractPackageJson(text);
    case 'tsconfig': return extractTsconfig(text);
    case 'workflow': return extractWorkflow(text);
    default: return extractTypeScript(text, kind);
  }
}
