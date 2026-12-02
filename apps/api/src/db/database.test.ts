import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "./database";

it("uses WAL, checks foreign keys, and makes a failed transaction invisible", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-db-"));
  const db = openDatabase(join(dir, "studio.sqlite"));
  try {
    expect(db.sqlite.prepare("PRAGMA journal_mode").get()).toEqual({
      journal_mode: "wal",
    });
    db.sqlite.exec(
      "CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE children(parent INTEGER REFERENCES parents(id));",
    );
    expect(() =>
      db.transaction(() => {
        db.sqlite.exec(
          "INSERT INTO parents VALUES (1); INSERT INTO children VALUES (2);",
        );
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(db.sqlite.prepare("SELECT id FROM parents").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
