import { expect, test } from "vitest";
import { journalRows } from "./import-journal.ts";

const encode = (s: string) => Buffer.from(s).toString("base64");
const kv = (key: string, value: string) => ({
  key: encode(key),
  value: encode(value),
});
const genesis = kv("/genesis", '["op-v1",10]');
const record = '{"admissions":[],"audit":{"position":1}}';
const kvs = [genesis, kv("/log/000000000001", record), kv("/writer", "node")];

test("preserves the deployment identity and audit-only entries, not the lease", () => {
  expect(journalRows({ kvs, count: 3 })).toEqual([
    '0,"{""genesis"":""[\\""op-v1\\"",10]""}"',
    '1,"{""admissions"":[],""audit"":{""position"":1}}"',
  ]);
});

test("rejects an incomplete export or missing journal positions", () => {
  expect(() => journalRows({ kvs, count: 3, more: true })).toThrow(
    /Incomplete/,
  );
  expect(() => journalRows({ kvs, count: 4 })).toThrow(/Incomplete/);
  expect(() =>
    journalRows({ kvs: [genesis, kv("/log/000000000002", record)], count: 2 }),
  ).toThrow(/out-of-order/);
  expect(() => journalRows({ kvs: [], count: 0 })).toThrow(/Missing genesis/);
});
