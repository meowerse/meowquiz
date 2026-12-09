/** The only database surface the store uses (D1 and the bun:sqlite test double both satisfy it). */
export interface D1Stmt {
  bind(...values: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}
export interface D1Like {
  prepare(sql: string): D1Stmt;
  /** One transaction: D1 has no BEGIN, so this is the only atomic unit. */
  batch(statements: D1Stmt[]): Promise<{ meta: { changes: number } }[]>;
}
