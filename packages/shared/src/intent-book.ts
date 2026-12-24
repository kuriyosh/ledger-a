import assert from "node:assert/strict";
import {
  type Address,
  type Hex,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from "viem";
import {
  type AuditEntry,
  ack,
  digest,
  type Event,
  emptyHead,
  type IntentState,
  type Network,
  recordHash,
  rejection,
  validateCalls,
  verify,
  verifyIntent,
} from "./intent.ts";

export class IntentBook {
  readonly network: Network;
  readonly records: AuditEntry[] = [];
  readonly states = new Map<Hex, IntentState>();
  private requests = new Map<string, IntentState>();
  private payloads = new Set<string>();
  constructor(network: Network) {
    this.network = network;
  }
  head() {
    const { position, recordHash } = this.records.at(-1) ?? emptyHead;
    return { position, recordHash };
  }
  get(key: { vaspId: number; requestId: string }) {
    return this.requests.get(`${key.vaspId}:${key.requestId}`);
  }
  async check(event: Event, raw?: Hex) {
    const n = this.network;
    const { intentHash } = event.proof;
    if (event.kind === "ack") {
      const proof = ack.parse(event.proof);
      const { intent } = proof;
      await verifyIntent(n, proof);
      await verify(
        n.relay.gateway,
        digest(n, "GatewayAck", proof),
        proof.ackSignature,
      );
      assert(
        !this.get(intent) &&
          !this.payloads.has(`${intent.sender}:${intent.payloadHash}`),
      );
      return;
    }
    const state = this.states.get(intentHash);
    assert(state && !state.result);
    const { intent } = state.ack;
    switch (event.kind) {
      case "accepted":
      case "denied": {
        await verify(
          n.relay.gateway,
          digest(n, "GatewaySubmission", event.proof),
          event.proof.signature,
        );
        if (event.kind === "denied") return;
        assert(raw);
        assert(raw.startsWith("0x02") && keccak256(raw) === event.proof.txHash);
        const tx = parseTransaction(raw);
        assert(
          tx.chainId === n.chainId &&
            tx.to?.toLowerCase() === n.relay.forwarder.toLowerCase() &&
            !tx.value &&
            tx.data,
        );
        assert.equal(
          await recoverTransactionAddress({
            serializedTransaction: raw as `0x02${string}`,
          }),
          n.relay.gateway,
        );
        const policy = await validateCalls(n, {
          intent,
          input: tx.data,
        });
        assert.equal(tx.gas, BigInt(policy.gas));
        return policy;
      }
      case "rejected":
        await verify(
          n.relay.gateway,
          digest(n, "GatewayRejection", rejection.parse(event.proof)),
          event.proof.signature,
        );
        break;
      case "expired":
        break;
    }
  }
  async replay(entry: AuditEntry, signer: Address, raw?: Hex) {
    const head = this.head();
    assert.equal(entry.position, head.position + 1);
    assert.equal(entry.recordHash, recordHash(entry.position, entry.event));
    await verify(
      signer,
      digest(this.network, "IntentRecord", entry),
      entry.signature,
    );
    await this.check(entry.event, raw);
    this.apply(entry);
  }
  apply(entry: AuditEntry) {
    const { event } = entry;
    this.records.push(entry);
    if (event.kind === "ack") {
      const { intent, intentHash } = event.proof;
      const state = { ack: event.proof };
      this.states.set(intentHash, state);
      this.requests.set(`${intent.vaspId}:${intent.requestId}`, state);
      this.payloads.add(`${intent.sender}:${intent.payloadHash}`);
      return;
    }
    const state = this.states.get(event.proof.intentHash);
    assert(state);
    if (event.kind === "denied") {
      state.denied = event;
      return;
    }
    state.result = event;
  }
}
