/** What ensureColumn needs of a better-sqlite3 connection. */
interface ColumnDatabase {
  exec(sql: string): void;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** Add a column to an existing table unless it already has one by that name. */
export function ensureColumn(
  db: ColumnDatabase,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
