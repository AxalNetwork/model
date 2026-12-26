import { compileSchema } from '../contracts.ts';

/** Whether a value matches a schema. `compileSchema` returns the list of problems, which is never false. */
export function matcher(schema: object): (value: unknown) => boolean {
  const problems = compileSchema(schema);
  return (value) => problems(value).length === 0;
}
