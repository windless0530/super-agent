import type { DatabaseSync, SQLInputValue } from "node:sqlite";

/**
 * Typed query boundary for Node 24's `node:sqlite`, whose `StatementSync.all()` / `.get()`
 * return `Record<string, SQLOutputValue>` rather than a generic row type.
 * Centralizing the row cast here keeps every store module free of ad-hoc `as unknown as` casts.
 */
export function queryAll<T extends object>(
  db: DatabaseSync,
  sql: string,
  ...params: SQLInputValue[]
): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

export function queryGet<T extends object>(
  db: DatabaseSync,
  sql: string,
  ...params: SQLInputValue[]
): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}
