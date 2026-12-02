import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";

export function openDatabase(path: string) {
  if (path !== ":memory:")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = new DatabaseSync(path);
  sqlite.exec(
    "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;",
  );
  const orm = drizzle(async (sql, values: SQLInputValue[], method) => {
    const statement = sqlite.prepare(sql);
    if (method === "run") {
      statement.run(...values);
      return { rows: [] };
    }
    if (method === "get") {
      const row = statement.get(...values);
      // The proxy's mapGetResult accepts an absent row even though its callback type does not.
      return { rows: (row && Object.values(row)) as SQLInputValue[] };
    }
    return { rows: statement.all(...values).map((row) => Object.values(row)) };
  });
  function transaction<T>(work: () => T): T {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      sqlite.exec("COMMIT");
      return value;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  return { sqlite, orm, transaction, close: () => sqlite.close() };
}
export type StudioDatabase = ReturnType<typeof openDatabase>;
