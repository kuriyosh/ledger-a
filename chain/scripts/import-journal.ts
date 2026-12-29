import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Export = {
  kvs: { key: string; value: string }[];
  count: number;
  more?: boolean;
};

export function journalRows(snapshot: Export) {
  assert(
    !snapshot.more && snapshot.count === snapshot.kvs.length,
    "Incomplete export",
  );
  const rows: string[] = [];
  const decode = (value: string) =>
    Buffer.from(value, "base64").toString("utf8");
  for (const kv of snapshot.kvs) {
    const key = decode(kv.key);
    if (key === "/writer") continue;
    const position = rows.length;
    const expected =
      position === 0
        ? "/genesis"
        : `/log/${String(position).padStart(12, "0")}`;
    assert.equal(key, expected, "Missing or out-of-order journal entry");
    const value = decode(kv.value);
    const entry = position === 0 ? { genesis: value } : JSON.parse(value);
    if (position) assert(Array.isArray(entry.admissions));
    rows.push(`${position},"${JSON.stringify(entry).replaceAll('"', '""')}"`);
  }
  assert(rows.length, "Missing genesis");
  return rows;
}

if (import.meta.main) {
  const rows = journalRows(JSON.parse(readFileSync(0, "utf8")));
  const schema = readFileSync(
    new URL("../execution/journal.sql", import.meta.url),
    "utf8",
  );
  // A truncated pipe must roll back both the schema and the imported records.
  console.log("BEGIN;");
  console.log(schema);
  console.log(
    "COPY admission.journal (position, entry) FROM STDIN WITH (FORMAT csv);",
  );
  for (const row of rows) console.log(row);
  console.log("\\.");
  console.log("COMMIT;");
}
