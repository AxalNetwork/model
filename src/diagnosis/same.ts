/**
 * What a change of one file cannot have done (#20). Two texts that compile to the same code cannot change a run, and two
 * that declare the same types cannot give a type error in another file. Null means that it is not known.
 */
import ts from 'typescript';

const CODE = /\.[cm]?tsx?$/;
const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true, isolatedModules: true, jsx: ts.JsxEmit.Preserve };
const sql = (text: string): string => text.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (part) => (part.startsWith("'") ? part : ' ')).replace(/\s+/g, ' ').trim();

export function sameRun(path: string, before: string | null, after: string | null): boolean | null {
  if (before === null || after === null) return false;
  if (before === after) return true;
  if (/\.(?:md|mdx|txt)$/.test(path)) return false;
  if (path.endsWith('.sql')) return sql(before) === sql(after);
  if (path.endsWith('.json')) try { return JSON.stringify(JSON.parse(before)) === JSON.stringify(JSON.parse(after)); } catch { return null; }
  if (path.endsWith('.d.ts')) return true;
  if (!CODE.test(path) && !/\.[cm]?jsx?$/.test(path)) return null;
  const code = (text: string): string => ts.transpileModule(text, { fileName: path, compilerOptions: { ...options, allowJs: true } }).outputText;
  return code(before) === code(after);
}

/** The types that other files see. Known only when every export says its type, because an inferred one can come from the body. */
export function sameTypes(path: string, before: string | null, after: string | null): boolean | null {
  if (before === null || after === null) return false;
  if (before === after) return true;
  if (!CODE.test(path)) return null;
  const declared = (text: string): string | null => {
    const out = ts.transpileDeclaration(text, { fileName: path, reportDiagnostics: true, compilerOptions: { ...options, declaration: true, isolatedDeclarations: true, strict: true } });
    return out.diagnostics?.length ? null : out.outputText;
  };
  const [a, b] = [declared(before), declared(after)];
  return a === null || b === null ? null : a === b;
}
