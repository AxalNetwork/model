export interface Statement { bind(...values: (string | number | null)[]): Statement; first<T>(): Promise<T | null>; run(): Promise<{ meta: { changes: number } }> }
export interface Env { DB: { prepare(sql: string): Statement; batch(list: Statement[]): Promise<{ meta: { changes: number } }[]> }; AI: { run(model: string, input: unknown): Promise<{ response: string }> }; AGENTS_ENABLED?: string }
export interface User { id: number; role: 'founder' | 'reviewer' | 'admin'; support_session: number }
