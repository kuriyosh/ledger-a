import { type Hex, keccak256, stringToHex, zeroAddress, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test } from "vitest";
import {
  digest,
  type Event,
  recordHash,
  requestId,
  sign,
} from "../src/intent.ts";
import { IntentBook } from "../src/intent-book.ts";

function fixture() {
  const account = () => privateKeyToAccount(generatePrivateKey());
  const gateway = account(),
    sequencer = account();
  const order = [account(), account(), account()];
  const network = {
    chainId: 31337,
    relay: {
      gateway: gateway.address,
      registry: zeroAddress,
      ledgerAccountImplementation: zeroAddress,
      exchangeExecutor: zeroAddress,
      exchangeRegistry: zeroAddress,
      mockUsdc: zeroAddress,
      tokens: [],
      signers: { 1: order[1].address, 2: order[2].address },
      forwarder: zeroAddress,
      salt: zeroHash,
    },
  };
  const book = new IntentBook(network);
  async function record(event: Event) {
    const head = book.head();
    const position = head.position + 1;
    const row = {
      position,
      event,
      recordHash: recordHash(position, event),
    };
    return {
      ...row,
      signature: await sign(sequencer, digest(network, "IntentRecord", row)),
    };
  }
  async function ack(vaspId: number, id = requestId()) {
    const intent = {
      vaspId,
      requestId: id,
      sender: order[vaspId].address,
      deadline: 1800000000,
      payloadHash: keccak256(stringToHex(id)),
    };
    const intentHash = digest(network, "RelayRequest", intent);
    const proof = {
      intent,
      intentHash,
      signature: await sign(order[vaspId], intentHash),
      ackSignature: await sign(
        gateway,
        digest(network, "GatewayAck", { intentHash }),
      ),
    };
    return { kind: "ack", proof } as const;
  }
  async function reject(intentHash: Hex) {
    const fields = {
      intentHash,
      blockHash: zeroHash,
      gasLimit: 400000,
      errorCode: "INSUFFICIENT_AVAILABLE_BALANCE" as const,
    };
    return {
      kind: "rejected",
      proof: {
        ...fields,
        signature: await sign(
          gateway,
          digest(network, "GatewayRejection", fields),
        ),
      },
    } as const;
  }
  const replay = async (event: Event) =>
    book.replay(await record(event), sequencer.address);
  return { book, sequencer, network, record, ack, reject, replay };
}

test("one VASP can resolve independent requests in any order", async () => {
  const f = fixture();
  const a = await f.ack(1),
    b = await f.ack(2);
  await f.replay(a);
  await f.replay(b);
  const next = await f.ack(1);
  await f.replay(next);
  await f.replay(await f.reject(next.proof.intentHash));
  await f.replay(await f.reject(b.proof.intentHash));
  expect(f.book.get(a.proof.intent)?.result).toBeUndefined();
  const rejection = await f.reject(a.proof.intentHash);
  await expect(
    f.replay({
      ...rejection,
      proof: { ...rejection.proof, errorCode: "ACCOUNT_FROZEN" },
    }),
  ).rejects.toThrow();
  await f.replay(rejection);
  await expect(f.replay(rejection)).rejects.toThrow();
  expect(f.book.records).toHaveLength(6);
});

test("rejects forks, request reuse, unsigned records and cross-network replay without advancing the head", async () => {
  const f = fixture();
  const a = await f.ack(1);
  const first = await f.record(a);
  await f.replay(a);
  await expect(
    f.replay(await f.ack(1, a.proof.intent.requestId)),
  ).rejects.toThrow();
  const second = await f.record(await f.ack(1));
  await expect(
    f.book.replay(
      { ...second, signature: first.signature },
      f.sequencer.address,
    ),
  ).rejects.toThrow();
  const other = new IntentBook({
    ...f.network,
    relay: { ...f.network.relay, salt: keccak256("0x1234") },
  });
  await expect(other.replay(first, f.sequencer.address)).rejects.toThrow();
  expect(f.book.head().position).toBe(1);
  expect(other.head().position).toBe(0);
});
