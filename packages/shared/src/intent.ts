import assert from "node:assert/strict";
import {
  type Abi,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  hashTypedData,
  keccak256,
  type LocalAccount,
  maxUint256,
  recoverAddress,
  stringToHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { z } from "zod";
import {
  exchangeExecutorAbi,
  exchangeRegistryAbi,
  kycRegistryAbi,
  ledgerForwarderAbi,
  ledgerTokenAbi,
} from "../../abis/src/index.ts";
import {
  forwardId,
  hashForwardBatch,
  hashForwardRequest,
} from "./forward-request.ts";

export type RelayConfig = {
  gateway: Address;
  forwarder: Address;
  salt: Hex;
  signers: Record<string, Address>;
  registry: Address;
  tokens: Address[];
  exchangeExecutor: Address;
  exchangeRegistry: Address;
  mockUsdc: Address;
};
export type Network = { chainId: number; relay: RelayConfig };
export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  new DataView(bytes.buffer).setBigUint64(
    0,
    (BigInt(Date.now()) << 16n) |
      BigInt(0x7000 | ((bytes[6] & 15) << 8) | bytes[7]),
  );
  bytes[8] = (bytes[8] & 63) | 128;
  return Buffer.from(bytes)
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}
const bytes = (n: number) =>
  z
    .string()
    .regex(new RegExp(`^0x[0-9a-f]{${2 * n}}$`))
    .transform((x) => x as Hex);
const hash = bytes(32),
  signature = bytes(65),
  seq = z.int().positive();
const data = z
  .string()
  .max(250000)
  .regex(/^0x(?:[0-9a-f]{2})+$/)
  .transform((x) => x as Hex);
export const intentSchema = z.strictObject({
  vaspId: seq.max(0xffffffff),
  requestId: z.uuidv7().lowercase(),
  sender: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .transform((x) => getAddress(x)),
  payloadHash: hash,
  deadline: seq.max(2 ** 48 - 1),
});
export type Intent = z.infer<typeof intentSchema>;
export const signedIntent = z.strictObject({
  intent: intentSchema,
  intentHash: hash,
  signature,
});
export const relayBody = signedIntent.extend({
  input: data,
});
export type RelayBody = z.infer<typeof relayBody>;
export const ack = signedIntent.extend({ ackSignature: signature });
export const rejection = z.strictObject({
  intentHash: hash,
  blockHash: hash,
  gasLimit: seq.max(60000000),
  errorCode: z.enum([
    "INSUFFICIENT_BALANCE",
    "INSUFFICIENT_AVAILABLE_BALANCE",
    "EXECUTION_REVERTED",
    "ACCOUNT_NOT_ELIGIBLE",
    "QUOTE_EXPIRED",
    "QUOTE_CHANGED",
    "SWAP_UNAVAILABLE",
    "INSUFFICIENT_ALLOWANCE",
    "INVALID_CHAIN_HASH",
    "REVERTED",
    "ACCOUNT_FROZEN",
  ]),
  signature,
});
export type RejectionCode = z.infer<typeof rejection>["errorCode"];
export const submission = z.strictObject({
  intentHash: hash,
  rawTx: data,
  signature,
});
export type SubmissionProof = Omit<z.infer<typeof submission>, "rawTx"> & {
  txHash: Hex;
};
export type Event =
  | { kind: "ack"; proof: z.infer<typeof ack> }
  | { kind: "rejected"; proof: z.infer<typeof rejection> }
  | {
      kind: "expired";
      proof: { intentHash: Hex; blockHash: Hex; height: number };
    }
  | {
      kind: "denied";
      proof: SubmissionProof;
      errorCode: string;
    }
  | { kind: "accepted"; proof: SubmissionProof; seq: number };
export type AuditEntry = {
  position: number;
  event: Event;
  recordHash: Hex;
  signature: Hex;
};
export type Checkpoint = {
  position: number;
  recordHash: Hex;
  blockHash: Hex;
  signature: Hex;
};
export type IntentState = {
  ack: z.infer<typeof ack>;
  result?: Exclude<Event, { kind: "ack" | "denied" }>;
  denied?: Extract<Event, { kind: "denied" }>;
};
export const emptyHead = { position: 0, recordHash: zeroHash };
export const payloadHash = (input: Hex) => keccak256(input);
const fields = {
  RelayRequest:
    "uint32 vaspId,bytes16 requestId,address sender,bytes32 payloadHash,uint48 deadline",
  GatewayAck: "bytes32 intentHash",
  GatewaySubmission: "bytes32 intentHash,bytes32 txHash",
  GatewayRejection:
    "bytes32 intentHash,bytes32 blockHash,uint256 gasLimit,bytes32 reasonHash",
  IntentRecord: "uint64 position,bytes32 recordHash",
  IntentCheckpoint: "uint64 position,bytes32 recordHash,bytes32 blockHash",
  OpIntentCheckpoint:
    "uint64 position,bytes32 recordHash,bytes32 blockHash,uint64 admitted",
};
export function digest(
  { chainId, relay }: Network,
  type: keyof typeof fields,
  message: Record<string, unknown>,
) {
  const values = { ...message };
  if (type === "RelayRequest")
    values.requestId = `0x${String(message.requestId).replaceAll("-", "")}`;
  if (type === "GatewayRejection")
    values.reasonHash = keccak256(stringToHex(String(message.errorCode)));
  return hashTypedData({
    domain: {
      name: "ledgerA Relay",
      version: "1",
      chainId,
      verifyingContract: relay.forwarder,
      salt: relay.salt,
    },
    types: {
      [type]: fields[type].split(",").map((field) => {
        const [type, name] = field.split(" ");
        return { type, name };
      }),
    },
    primaryType: type,
    message: values,
  });
}
export function sign(signer: LocalAccount, hash: Hex) {
  assert(signer.sign);
  return signer.sign({ hash });
}
export async function verify(address: Address, hash: Hex, signature: Hex) {
  assert.equal(
    await recoverAddress({ hash, signature }),
    address,
    "Invalid signature",
  );
}
export async function verifyIntent(
  network: Network,
  { intent, intentHash, signature }: z.infer<typeof signedIntent>,
) {
  assert.equal(digest(network, "RelayRequest", intent), intentHash);
  await verify(network.relay.signers[intent.vaspId], intentHash, signature);
}
export function recordHash(position: number, event: Event) {
  const keys = new Set<string>();
  JSON.stringify(event, (key, v) => {
    keys.add(key);
    return v;
  });
  return keccak256(
    encodeAbiParameters(
      [{ type: "uint64" }, { type: "string" }],
      [BigInt(position), JSON.stringify(event, [...keys].sort())],
    ),
  );
}
export type ForwardPayload = {
  from: Address;
  to: Address;
  prevChainHash: Hex;
  requestId: Hex;
  gas: string;
  value: string;
  deadline: number;
  data: Hex;
  signature: Hex;
};
export function calldata(payload: ForwardPayload | ForwardPayload[]) {
  const calls = [payload]
    .flat()
    .map((p) => ({ ...p, gas: BigInt(p.gas), value: BigInt(p.value) }));
  return calls.length > 1
    ? encodeFunctionData({
        abi: ledgerForwarderAbi,
        functionName: "executeAll",
        args: [calls],
      })
    : encodeFunctionData({
        abi: ledgerForwarderAbi,
        functionName: "execute",
        args: [calls[0]],
      });
}
function canonical(
  abi: Abi,
  data: Hex,
  decoded: { functionName: string; args?: readonly unknown[] },
) {
  assert.equal(
    encodeFunctionData({
      abi,
      functionName: decoded.functionName,
      args: decoded.args,
    }),
    data,
  );
}
export async function validateCalls(
  network: Network,
  { intent, input }: Pick<RelayBody, "intent" | "input">,
) {
  const { relay, chainId } = network;
  assert.equal(payloadHash(input), intent.payloadHash);
  const decoded = decodeFunctionData({ abi: ledgerForwarderAbi, data: input });
  assert(
    decoded.functionName === "execute" || decoded.functionName === "executeAll",
  );
  const calls =
    decoded.functionName === "execute" ? [decoded.args[0]] : decoded.args[0];
  assert(
    decoded.functionName === "execute" ||
      (calls.length >= 2 && calls.length <= 4),
  );
  const domain = { chainId, verifyingContract: relay.forwarder };
  const prevChainHash = calls[0].prevChainHash;
  let total = 0n;
  for (const call of calls) {
    assert(
      call.from === intent.sender &&
        call.prevChainHash === prevChainHash &&
        call.deadline === intent.deadline &&
        call.requestId === forwardId(intent.requestId) &&
        call.value === 0n &&
        (call.to === zeroAddress
          ? calls.length === 1 && call.gas === 0n && call.data === "0x"
          : call.gas > 0n),
    );
    total += call.gas;
    await verify(
      call.from,
      calls.length === 1
        ? hashForwardRequest(domain, call)
        : hashForwardBatch(domain, calls, call.from),
      call.signature,
    );
  }
  canonical(ledgerForwarderAbi, input, decoded);
  const gas =
    Number((64n * total + 62n) / 63n) +
    21000 +
    100000 * calls.length +
    20 * (input.length - 2);
  assert(gas <= 60000000);
  const a = calls[0];
  if (a.to === zeroAddress)
    return { gas, role: "cancel", prevChainHash } as const;
  if (a.to === relay.registry) {
    const call = decodeFunctionData({ abi: kycRegistryAbi, data: a.data });
    canonical(kycRegistryAbi, a.data, call);
    assert(
      calls.length === 1 &&
        [
          "registerAccount",
          "suspendAccount",
          "reinstateAccount",
          "revokeAccount",
          "renewAccount",
          "setVaspEndpoint",
        ].includes(call.functionName),
    );
    if (call.functionName === "registerAccount")
      assert([1, 2].includes(call.args[1]));
    return { gas, prevChainHash, role: "admin" } as const;
  }
  const allTokens = [...relay.tokens, relay.mockUsdc];
  const approval = (entry: typeof a, token: Address, amount?: bigint) => {
    assert(entry.to === token);
    const call = decodeFunctionData({ abi: ledgerTokenAbi, data: entry.data });
    canonical(ledgerTokenAbi, entry.data, call);
    assert(
      call.functionName === "approve" &&
        call.args[0] === relay.exchangeExecutor &&
        call.args[1] < maxUint256,
    );
    if (amount !== undefined) assert.equal(call.args[1], amount);
  };
  const last = calls[calls.length - 1];
  if (last.to === relay.exchangeRegistry) {
    assert(calls.length === allTokens.length + 1);
    for (const [i, token] of allTokens.entries()) approval(calls[i], token);
    const call = decodeFunctionData({
      abi: exchangeRegistryAbi,
      data: last.data,
    });
    canonical(exchangeRegistryAbi, last.data, call);
    assert(call.functionName === "setTerms" && call.args[0].length > 0);
    for (const o of call.args[0])
      assert(
        allTokens.includes(o.tokenIn) &&
          allTokens.includes(o.tokenOut) &&
          o.tokenIn !== o.tokenOut,
      );
    return { gas, prevChainHash, role: "inventory" } as const;
  }
  const execution = calls.length === 3 ? calls[1] : a;
  if (execution.to === relay.exchangeExecutor) {
    const call = decodeFunctionData({
      abi: exchangeExecutorAbi,
      data: execution.data,
    });
    canonical(exchangeExecutorAbi, execution.data, call);
    assert(
      call.functionName === "exchange" ||
        call.functionName === "exchangeTransfer",
    );
    const [order, authorization] = call.args;
    assert(
      order.payer === intent.sender &&
        (order.payer === order.recipient) ===
          (call.functionName === "exchange") &&
        order.recipient !== zeroAddress &&
        order.inventory !== zeroAddress &&
        order.tokenIn !== order.tokenOut &&
        allTokens.includes(order.tokenOut) &&
        // A peer's approval can expire before the quoted order.
        order.deadline >= BigInt(intent.deadline) &&
        order.amount > 0n &&
        order.limit > 0n,
    );
    if (order.tokenIn === relay.mockUsdc)
      assert(calls.length === 1 && authorization.length === 132);
    else {
      assert(
        calls.length === 3 &&
          relay.tokens.includes(order.tokenIn) &&
          authorization === "0x",
      );
      approval(
        a,
        order.tokenIn,
        order.exactOutput ? order.limit : order.amount,
      );
      approval(last, order.tokenIn, 0n);
    }
    return { gas, prevChainHash, role: "exchange" } as const;
  }
  assert(calls.length === 1 && relay.tokens.includes(a.to));
  const call = decodeFunctionData({ abi: ledgerTokenAbi, data: a.data });
  canonical(ledgerTokenAbi, a.data, call);
  assert(call.functionName === "transfer");
  return {
    gas,
    prevChainHash,
    role: call.functionName,
    recipient: call.args[0],
  } as const;
}
export class RpcFailure extends Error {
  code: number;
  data?: Hex;
  constructor(error: { message: string; code: number; data?: Hex }) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}
export function intentRpc(url: string) {
  return async <T>(method: string, ...params: unknown[]): Promise<T> => {
    const reply = await fetch(new URL("/rpc", url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(10000),
    });
    if (!reply.ok) throw Error(`RPC ${reply.status}`);
    const body = await reply.json();
    if (body.error) throw new RpcFailure(body.error);
    assert("result" in body);
    return body.result;
  };
}
