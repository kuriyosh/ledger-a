import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { getAddress, type Hex, parseTransaction, toHex } from "viem";
import { RpcError } from "./op.ts";
import {
  type Account,
  type Admission,
  type Block,
  InvalidRequest,
  type Sequencer,
  type Simulation,
} from "./sequencer.ts";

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
const address = (x: unknown) => getAddress(hex(x, 20));
const hash = (x: unknown) => hex(x, 32);
function quantity(x: unknown) {
  check(typeof x === "string" && /^0x[\da-f]{1,64}$/i.test(x));
  return BigInt(x);
}
function object(x: unknown): Record<string, unknown> {
  check(x && typeof x === "object" && !Array.isArray(x));
  return x as Record<string, unknown>;
}

function blockAt(node: Sequencer, tag: unknown = "latest"): Block | undefined {
  if (["latest", "safe", "finalized", "pending"].includes(String(tag)))
    return node.finalized();
  if (tag === "earliest") return node.blocks[0];
  if (typeof tag === "object") {
    const ref = object(tag);
    if (ref.blockHash) return node.byHash.get(hash(ref.blockHash));
    tag = ref.blockNumber;
  }
  return node.blocks[Number(quantity(tag))];
}
function numberAt(node: Sequencer, tag: unknown) {
  const block = blockAt(node, tag);
  if (!block) throw new Fault(-32001, "Unknown block");
  return Number(block.header.number);
}
function proof(node: Sequencer, entry: Admission) {
  const { raw, receivedAtMs, seq, ...rest } = entry;
  const forwardError = node.exclusions.get(entry.txHash) ?? null;
  return {
    ...rest,
    seq: String(seq),
    receivedAtMs: String(receivedAtMs),
    rawTx: raw,
    source: "sequencer",
    forwardStatus: forwardError
      ? "rejected"
      : node.positions.has(entry.txHash)
        ? "forwarded"
        : "queued",
    forwardError,
  };
}
function transaction(node: Sequencer, key: Hex) {
  const entry = node.lookup.get(key);
  if (!entry || node.exclusions.has(key)) return null;
  const pos = node.positions.get(key);
  const block = pos && node.blocks[pos.height];
  const tx = parseTransaction(entry.raw as `0x02${string}`);
  const priority = tx.maxPriorityFeePerGas ?? 0n;
  return {
    hash: key,
    from: entry.sender,
    to: tx.to ?? null,
    nonce: toHex(tx.nonce ?? 0),
    gas: toHex(tx.gas ?? 0n),
    gasPrice: toHex(priority),
    maxFeePerGas: toHex(tx.maxFeePerGas ?? 0n),
    maxPriorityFeePerGas: toHex(priority),
    value: toHex(tx.value ?? 0n),
    input: tx.data ?? "0x",
    type: "0x2",
    accessList: tx.accessList ?? [],
    chainId: toHex(node.chainId),
    r: tx.r,
    s: tx.s,
    v: toHex(tx.yParity ?? 0),
    yParity: toHex(tx.yParity ?? 0),
    blockHash: block?.hash ?? null,
    blockNumber: block?.header.number ?? null,
    transactionIndex: pos ? toHex(pos.index) : null,
  };
}
function receipt(node: Sequencer, key: Hex) {
  const pos = node.positions.get(key);
  if (!pos) return null;
  const block = node.blocks[pos.height];
  const result = block.results[pos.index];
  const tx = transaction(node, key);
  if (!tx) return null;
  const common = {
    transactionHash: key,
    transactionIndex: tx.transactionIndex,
    blockNumber: tx.blockNumber,
    blockHash: tx.blockHash,
  };
  const first = block.results
    .slice(0, pos.index)
    .reduce((n, r) => n + r.logs.length, 0);
  return {
    ...common,
    from: tx.from,
    to: tx.to,
    type: tx.type,
    contractAddress: result.contractAddress,
    status: block.success[pos.index] ? "0x1" : "0x0",
    gasUsed: toHex(result.gasUsed),
    cumulativeGasUsed: toHex(result.cumulativeGasUsed),
    effectiveGasPrice: tx.gasPrice,
    logsBloom: result.logsBloom,
    logs: result.logs.map((log, i) => ({
      ...log,
      ...common,
      logIndex: toHex(first + i),
      removed: false,
    })),
  };
}
function logs(node: Sequencer, filter: Record<string, unknown>) {
  const { blockHash, fromBlock, toBlock, topics = [] } = filter;
  check(!blockHash || (!fromBlock && !toBlock));
  const tag = blockHash ? { blockHash } : undefined;
  const from = numberAt(node, tag ?? fromBlock),
    to = numberAt(node, tag ?? toBlock);
  check(
    to >= from &&
      to - from <= 10000 &&
      Array.isArray(topics) &&
      topics.length <= 4,
  );
  const addresses =
    filter.address === undefined
      ? []
      : (Array.isArray(filter.address) ? filter.address : [filter.address]).map(
          (a) => hex(a, 20),
        );
  const match = topics.map((t) =>
    t === null ? [] : (Array.isArray(t) ? t : [t]).map(hash),
  );
  const out = [];
  for (let n = from; n <= to; n++)
    for (const key of node.blocks[n].transactions)
      for (const log of receipt(node, key)?.logs ?? []) {
        if (addresses.length && !addresses.includes(log.address)) continue;
        if (
          match.length <= log.topics.length &&
          match.every(
            (allowed, i) => !allowed.length || allowed.includes(log.topics[i]),
          )
        )
          out.push(log);
        if (out.length > 10000) throw new Fault(-32005, "Too many logs");
      }
  return out;
}
async function simulate(
  node: Sequencer,
  call: Record<string, unknown>,
  tag: unknown,
  estimate: boolean,
) {
  const max =
    call.gas === undefined
      ? node.gasLimit
      : Math.min(node.gasLimit, Number(quantity(call.gas)));
  const query = {
    kind: "call",
    number: numberAt(node, tag),
    from: call.from ? address(call.from) : undefined,
    to: call.to ? address(call.to) : undefined,
    value: toHex(quantity(call.value ?? "0x0")),
    data: hex(call.input ?? call.data ?? "0x"),
  };
  const run = (gas: number) =>
    tag === "pending"
      ? node.pendingRead<Simulation>({ ...query, gas })
      : node.read<Simulation>({ ...query, gas });
  const result = await run(max);
  if (!result.success) throw new Fault(3, "execution reverted", result.data);
  if (!estimate) return result.data;
  let low = 20999,
    high = max;
  while (high - low > Math.max(1, high / 100)) {
    const gas = Math.floor((high + low) / 2);
    try {
      if ((await run(gas)).success) high = gas;
      else low = gas;
    } catch (e) {
      if (!(e instanceof InvalidRequest)) throw e;
      low = gas;
    }
  }
  return toHex(high);
}

export function rpcServer(node: Sequencer, writable: () => boolean) {
  async function dispatch(method: string, params: unknown[]) {
    const [a, b, c] = params;
    const op = node.op;
    if (op) {
      if (method === "ledgera_waitForFinality") {
        const timeout = b ?? 10000;
        check(typeof timeout === "number" && timeout >= 0 && timeout <= 30000);
        return op.wait(hash(a), timeout);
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
    }
    switch (method) {
      case "net_version":
        return String(node.chainId);
      case "web3_clientVersion":
        return "ledgerA/reth-raft/1";
      case "eth_chainId":
        return toHex(node.chainId);
      case "eth_blockNumber":
        return toHex(node.blocks.length - 1);
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x1";
      case "eth_accounts":
        return [];
      case "eth_sendRawTransaction":
      case "ledgera_sendRawTransaction": {
        if (!writable()) throw new Fault(-32002, "Not leader");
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
        if (!writable()) throw new Fault(-32002, "Not leader");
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
          ...(op
            ? await node.opCheckpoint()
            : { checkpoint: node.checkpoint() ?? null }),
          entries: node.book.records.slice(start - 1, start - 1 + limit),
        };
      }
      case "ledgera_getReceiptCommitments": {
        const height = numberAt(node, a);
        check(
          typeof b === "number" && Number.isInteger(b) && b > 0 && b <= 1000,
        );
        const rows = [];
        for (const [n, range] of node.ranges) {
          if (n > height) break;
          const block = node.blocks[n];
          rows.push({
            blockNumber: String(n),
            blockHash: block.hash,
            args: {
              fromSeq: String(range.from),
              toSeq: String(range.to),
              headHash: block.header.extraData,
            },
          });
        }
        return rows.slice(-b).reverse();
      }
      case "ledgera_getBatch":
        return node.publication(Number(quantity(a)));
      case "ledgera_getReceipt": {
        const entry = node.lookup.get(hash(a));
        return entry ? proof(node, entry) : null;
      }
      case "ledgera_waitForFinality": {
        const key = hash(a);
        const timeout = b ?? 10000;
        check(typeof timeout === "number" && timeout >= 0 && timeout <= 30000);
        const end = Date.now() + timeout;
        while (
          !node.positions.has(key) &&
          !node.exclusions.has(key) &&
          Date.now() < end &&
          !node.stopped()
        )
          await sleep(50);
        return node.exclusions.has(key)
          ? { excluded: node.exclusions.get(key) }
          : receipt(node, key);
      }
      case "eth_getBlockByNumber":
      case "eth_getBlockByHash": {
        const block = method.endsWith("Hash")
          ? node.byHash.get(hash(a))
          : blockAt(node, a);
        if (!block) return null;
        const range = node.ranges.get(Number(block.header.number));
        return {
          ...block.header,
          hash: block.hash,
          uncles: [],
          withdrawals: [],
          totalDifficulty: "0x0",
          transactions: b
            ? block.transactions.map((key) => transaction(node, key))
            : block.transactions,
          ledgerAReceiptRange: range ?? null,
        };
      }
      case "eth_getTransactionByHash":
        return transaction(node, hash(a));
      case "eth_getTransactionReceipt":
        return receipt(node, hash(a));
      case "eth_getBlockReceipts":
        return (
          blockAt(node, a)?.transactions.map((key) => receipt(node, key)) ??
          null
        );
      case "eth_getLogs":
        return logs(node, object(a));
      case "eth_getStorageAt":
        return (c === "pending" ? node.pendingRead : node.read)({
          kind: "storage",
          address: address(a),
          slot: toHex(quantity(b)),
          number: numberAt(node, c),
        });
      case "eth_getTransactionCount":
      case "eth_getBalance":
      case "eth_getCode": {
        const sender = address(a);
        if (method === "eth_getTransactionCount" && b === "pending")
          return toHex(
            node.nonces.get(sender) ?? (await node.account(sender)).nonce,
          );
        const state =
          b === "pending"
            ? await node.pendingRead<Account>({
                kind: "account",
                address: sender,
              })
            : await node.account(sender, numberAt(node, b));
        return method === "eth_getBalance"
          ? state.balance
          : method === "eth_getCode"
            ? state.code
            : toHex(state.nonce);
      }
      case "eth_call":
      case "eth_estimateGas":
        return simulate(node, object(a), b, method === "eth_estimateGas");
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
            height: node.op
              ? Number((await node.op.block("latest")).number)
              : node.blocks.length - 1,
            pending: node.pending(),
          },
        );
      if (url.pathname === "/v1/status")
        return send(200, {
          lastSeq: String(node.entries.length),
          lastCommittedSeq: String(node.entries.length - node.pending()),
          queueLength: node.pending(),
          blocked: node.op?.blocked(),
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
      if (
        !node.op &&
        writable() &&
        body.every(
          (item) =>
            item?.jsonrpc === "2.0" &&
            item.method === "eth_sendRawTransaction" &&
            Array.isArray(item.params) &&
            item.params.length === 1 &&
            typeof item.params[0] === "string" &&
            /^0x(?:[a-f0-9]{2})*$/i.test(item.params[0]),
        )
      ) {
        const receivedAtMs = Date.now();
        const outcomes = await node.batch(
          body.map((item) => ({ raw: hex(item.params[0]), receivedAtMs })),
        );
        return send(
          200,
          outcomes.map((item, i) => ({
            jsonrpc: "2.0",
            id: body[i].id ?? null,
            ...("error" in item
              ? {
                  error: {
                    code: -32000,
                    message: item.error,
                    data: { reason: item.error },
                  },
                }
              : { result: item.txHash }),
          })),
        );
      }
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
