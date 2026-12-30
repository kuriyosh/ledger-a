import { createServer } from "node:http";
import type { Hex } from "viem";
import { settlement } from "../../packages/shared/src/settlement.ts";
import { RpcError } from "./op.ts";
import { type Admission, InvalidRequest, type Sequencer } from "./sequencer.ts";

class Fault extends Error {
  code: number;
  data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
function check(condition: unknown): asserts condition {
  if (!condition) throw new Fault(-32602, "Invalid params");
}
function hex(value: unknown, length?: number): Hex {
  check(
    typeof value === "string" &&
      /^0x(?:[0-9a-fA-F]{2})*$/.test(value) &&
      (length === undefined || value.length === length * 2 + 2),
  );
  return value.toLowerCase() as Hex;
}
const hash = (x: unknown) => hex(x, 32);
function quantity(x: unknown) {
  check(typeof x === "string" && /^0x[\da-f]{1,64}$/i.test(x));
  return BigInt(x);
}
function object(x: unknown): Record<string, unknown> {
  check(x && typeof x === "object" && !Array.isArray(x));
  return x as Record<string, unknown>;
}

function proof(node: Sequencer, entry: Admission) {
  const { raw, receivedAtMs, seq, ...rest } = entry;
  return {
    ...rest,
    seq: String(seq),
    receivedAtMs: String(receivedAtMs),
    rawTx: raw,
    source: "sequencer",
    forwardStatus: node.positions.has(entry.txHash) ? "forwarded" : "queued",
    forwardError: null,
  };
}
export function rpcServer(node: Sequencer, writable: () => boolean) {
  async function dispatch(method: string, params: unknown[]) {
    const [a, b] = params;
    const op = node.op;
    if (
      method === "ledgera_waitForFinality" ||
      method === settlement.waitMethod
    ) {
      const timeout = b ?? 10000;
      check(typeof timeout === "number" && timeout >= 0 && timeout <= 30000);
      return op.wait(
        hash(a),
        timeout,
        method === settlement.waitMethod ? settlement.blockTag : "finalized",
      );
    }
    if (method === "ledgera_getReceiptCommitments") {
      check(
        typeof b === "number" && Number.isInteger(b) && b >= 1 && b <= 1000,
      );
      const height = Number(quantity(a));
      check(
        Number.isSafeInteger(height) &&
          height <= Number((await op.block("latest")).number),
      );
      return op.commitments(height, b);
    }
    if (method === "ledgera_getBatch")
      throw new Fault(-32601, "Use OP derivation");
    if (method === "eth_call" && b === "pending" && node.pending())
      throw new Fault(-32002, "OP inclusion pending");
    if (
      /^(?:web3_clientVersion|net_version|eth_(?:chainId|blockNumber|gasPrice|maxPriorityFeePerGas|feeHistory|getBlockByNumber|getBlockByHash|getTransactionByHash|getTransactionReceipt|getBlockReceipts|getLogs|getStorageAt|getTransactionCount|getBalance|getCode|call|estimateGas))$/.test(
        method,
      )
    )
      return op.request(method, ...params);
    switch (method) {
      case "eth_accounts":
        return [];
      case "eth_sendRawTransaction":
      case "ledgera_sendRawTransaction": {
        if (!writable()) throw new Fault(-32002, "Admission unavailable");
        const [item] = await node.batch([
          { raw: hex(a), receivedAtMs: Date.now() },
        ]);
        if ("error" in item)
          throw new Fault(-32000, item.error, { reason: item.error });
        return method === "eth_sendRawTransaction"
          ? item.txHash
          : { txHash: item.txHash, receipt: proof(node, item) };
      }
      case "ledgera_ackIntent":
      case "ledgera_rejectIntent":
      case "ledgera_submitIntent":
      case "ledgera_expireIntent": {
        if (!writable()) throw new Fault(-32002, "Admission unavailable");
        return node.changeIntent(method, object(a));
      }
      case "ledgera_getIntent": {
        check(node.book);
        const key = object(a);
        check(
          key.intentHash ||
            (typeof key.requestId === "string" &&
              Number.isSafeInteger(key.vaspId)),
        );
        const state = key.intentHash
          ? node.book.states.get(hash(key.intentHash))
          : node.book.get({
              vaspId: Number(key.vaspId),
              requestId: String(key.requestId),
            });
        return { state: state ?? null };
      }
      case "ledgera_getIntentLog": {
        check(node.book);
        const start = Number(a ?? 1),
          limit = Number(b ?? 100);
        check(
          Number.isSafeInteger(start) &&
            start >= 1 &&
            Number.isInteger(limit) &&
            limit > 0 &&
            limit <= 1000,
        );
        return {
          ...(await node.opCheckpoint()),
          entries: node.book.records.slice(start - 1, start - 1 + limit),
        };
      }
      case "ledgera_getReceipt": {
        const entry = node.lookup.get(hash(a));
        return entry ? proof(node, entry) : null;
      }
      default:
        throw new Fault(-32601, "Method not found");
    }
  }
  async function handle(input: unknown) {
    const base: { jsonrpc: string; id: unknown } = { jsonrpc: "2.0", id: null };
    try {
      const req = object(input);
      base.id = req.id ?? null;
      if (
        req.jsonrpc !== "2.0" ||
        typeof req.method !== "string" ||
        !Array.isArray(req.params ?? [])
      )
        throw new Fault(-32600, "Invalid Request");
      return {
        ...base,
        result: await dispatch(req.method, (req.params ?? []) as unknown[]),
      };
    } catch (e) {
      const error =
        e instanceof Fault || e instanceof RpcError
          ? e
          : e instanceof InvalidRequest
            ? new Fault(-32000, e.message)
            : new Fault(-32603, "Internal error");
      return {
        ...base,
        error: { code: error.code, message: error.message, data: error.data },
      };
    }
  }
  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/leader" || url.pathname === "/health")
        return send(
          !node.stopped() && (url.pathname === "/health" || writable())
            ? 200
            : 503,
          {
            leader: writable(),
            height: Number((await node.op.block("latest")).number),
            pending: node.pending(),
          },
        );
      if (url.pathname === "/v1/status")
        return send(200, {
          lastSeq: String(node.entries.length),
          lastCommittedSeq: String(node.entries.length - node.pending()),
          queueLength: node.pending(),
          blocked: node.op.blocked(),
          evidenceConflict: node.evidenceConflict(),
        });
      if (url.pathname === "/v1/log/head")
        return send(200, {
          seq: String(node.entries.length),
          entryHash: node.head(),
        });
      if (url.pathname === "/v1/log") {
        const from = Number(url.searchParams.get("fromSeq") ?? 1),
          limit = Number(url.searchParams.get("limit") ?? 100);
        check(
          Number.isSafeInteger(from) &&
            from > 0 &&
            Number.isInteger(limit) &&
            limit > 0 &&
            limit <= 1000,
        );
        return send(200, {
          entries: node.entries
            .slice(from - 1, from - 1 + limit)
            .map((e) => proof(node, e)),
        });
      }
      const lookup =
        req.method === "POST" && url.pathname === "/v1/receipts/lookup";
      if (!lookup && url.pathname.startsWith("/v1/receipts/")) {
        const entry = node.lookup.get(
          hash(url.pathname.slice("/v1/receipts/".length)),
        );
        return entry ? send(200, proof(node, entry)) : send(404, null);
      }
      if (
        req.method !== "POST" ||
        (!lookup && !["/", "/rpc"].includes(url.pathname))
      )
        return send(404, null);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 512000) return send(413, null);
        chunks.push(part);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (lookup) {
        check(Array.isArray(body?.txHashes) && body.txHashes.length <= 100);
        return send(200, {
          receipts: body.txHashes.flatMap((key: unknown) => {
            const e = node.lookup.get(hash(key));
            return e ? [proof(node, e)] : [];
          }),
        });
      }
      if (!Array.isArray(body)) return send(200, await handle(body));
      check(body.length > 0 && body.length <= 100);
      send(200, await Promise.all(body.map(handle)));
    } catch (e) {
      send(400, {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: e instanceof Fault ? e.code : -32700,
          message: "Invalid request",
        },
      });
    }
  });
}
