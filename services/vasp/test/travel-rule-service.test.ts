import type { Deployment } from "@ledgera/config";
import { forwardId } from "@ledgera/shared/forward-request";
import { type Address, type Hex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test, vi } from "vitest";
import type { registryChain } from "../src/chain.ts";
import type { VaspStore } from "../src/db/store.ts";
import { type Transfer, transferBytes } from "../src/db/transfers.ts";
import type { TravelRuleStore } from "../src/db/travel-rules.ts";
import {
  maximumTravelRuleTtlSeconds,
  type TravelMessage,
  transferRef,
} from "../src/travel-rule-model.ts";
import { travelRuleService } from "../src/travel-rules.ts";

const sender = "0x1111111111111111111111111111111111111111";
const recipient = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const signer = privateKeyToAccount(generatePrivateKey());
const signedAt = Math.floor(Date.now() / 1_000);
const name = { primaryIdentifier: "Test", secondaryIdentifier: "Person" };
const deployment: Deployment = {
  environment: "raft",
  receiptSigner: recipient,
  chainId: 31337,
  relay: {
    gateway: sender,
    tokens: [token, token],
    registry: token,
    exchangeExecutor: token,
    exchangeRegistry: token,
    mockUsdc: token,
    forwarder: sender,
    salt: `0x${"0".repeat(64)}`,
    signers: { "1": sender },
  },
  enforcementBlock: 1,
  auditStartBlock: 1,
  vasps: { network: 0, a: 1, b: 2 },
  contracts: {
    kycRegistry: sender,
    ledgerForwarder: sender,
    tJPY: recipient,
    tUSD: token,
    exchangeExecutor: recipient,
    exchangeRegistry: recipient,
    currencyRegistry: recipient,
    mockUsdc: recipient,
    consortiumSafe: recipient,
  },
};
const requestId = "0193f836-a000-7000-8000-000000000001";
const refId = transferRef(
  forwardId(requestId),
  sender,
  recipient,
  token,
  1000000n,
);
const message: TravelMessage = {
  requestId,
  refId,
  originatorVaspId: 1,
  beneficiaryVaspId: 2,
  token,
  amount: "1000000",
  expiry: signedAt + 600,
  originator: {
    address: sender,
    naturalPerson: {
      name,
      dateOfBirth: "1980-01-01",
      geographicAddress: { country: "JP", addressLine: "Fixture" },
      customerIdentification: "A-000001",
    },
  },
  beneficiary: { address: recipient, naturalPerson: { name } },
};

function fixture(auto: boolean) {
  const inbox = vi.fn(
    async (
      input: TravelMessage,
      nameMatch: boolean | null,
      decision?: Parameters<TravelRuleStore["inbox"]>[2],
    ) => ({
      refId: transferBytes(input.refId),
      payload: input,
      status: decision?.status ?? "pending",
      nameMatch,
      attestation:
        decision?.status === "approved" ? decision.attestation : null,
      signature:
        decision?.status === "approved"
          ? transferBytes(decision.signature)
          : null,
    }),
  );
  const store = { inbox } as unknown as TravelRuleStore;
  const customerAt = vi.fn(async (_address: Address) => ({
    familyName: "Another",
    givenName: "Person",
    kycStatus: "approved",
  }));
  const kyc = { customerAt } as unknown as Pick<
    VaspStore,
    "customer" | "customerAt"
  >;
  const chain = {
    async recipient() {
      return { eligible: true, vaspId: 2, needsTravelRule: false };
    },
    async travelEvent(_transaction: Hex) {
      return false;
    },
  };
  const registry = {} as Pick<ReturnType<typeof registryChain>, "vasp">;
  const rules = travelRuleService(
    store,
    kyc,
    registry,
    chain,
    deployment,
    2,
    signer,
    auto,
    600,
  );
  return { rules, inbox, customerAt };
}

test("rejects a different originator or excessive signed lifetime before saving", async () => {
  const { rules, inbox, customerAt } = fixture(true);
  await expect(rules.receive(3, message, signedAt)).rejects.toMatchObject({
    status: 403,
  });
  const tooFar = {
    ...message,
    expiry: signedAt + maximumTravelRuleTtlSeconds + 1,
  };
  await expect(rules.receive(1, tooFar, signedAt)).rejects.toMatchObject({
    code: "TRAVEL_RULE_EXPIRY_INVALID",
  });
  expect(customerAt).not.toHaveBeenCalled();
  expect(inbox).not.toHaveBeenCalled();
});

test("refuses to approve a changed payment under the same reference", async () => {
  const { rules, inbox } = fixture(true);
  for (const change of [
    { amount: "2" },
    { requestId: "0193f836-a000-7000-8000-000000000002" },
    { refId: zeroHash },
  ]) {
    await expect(
      rules.receive(1, { ...message, ...change }, signedAt),
    ).rejects.toMatchObject({ status: 403 });
  }
  expect(inbox).not.toHaveBeenCalled();
});

test("checks stored approval against the outgoing transfer and current peer key before signing", async () => {
  const peer = fixture(true);
  const reply = await peer.rules.receive(1, message, signedAt);
  if (reply.status !== "approved") throw Error("Expected approval");
  const entry = {
    ...reply,
    counterpartyVaspId: 2,
    refId: transferBytes(refId),
    payload: { ...message },
    signature: transferBytes(reply.signature),
  };
  const row = {
    id: `tr_${requestId}`,
    refId: entry.refId,
    amount: 1000000n,
    token: transferBytes(token),
    counterpartyAddress: transferBytes(recipient),
    counterpartyVaspId: 2,
  } as Transfer;
  const advance = vi.fn();
  const vasp = { status: 1, permissions: 1, travelRuleSigner: signer.address };
  const service = travelRuleService(
    { message: async () => entry, advance } as unknown as TravelRuleStore,
    {} as VaspStore,
    { vasp: vi.fn().mockResolvedValue(vasp) },
    { recipient: vi.fn(), travelEvent: vi.fn() },
    deployment,
    1,
    signer,
    false,
    600,
  );
  await expect(service.approvalExpiry(row, sender)).resolves.toBe(
    message.expiry,
  );
  expect(advance).not.toHaveBeenCalled();
  await expect(
    service.approvalExpiry({ ...row, amount: 1n }, sender),
  ).resolves.toBeUndefined();
  vasp.travelRuleSigner = recipient;
  await expect(service.approvalExpiry(row, sender)).resolves.toBeUndefined();
  expect(advance).toHaveBeenCalledWith(row, refId, { status: "rejected" });
  entry.payload.expiry = signedAt;
  await expect(service.approvalExpiry(row, sender)).resolves.toBeUndefined();
  expect(advance).toHaveBeenCalledWith(row, refId, { status: "expired" });
});

test("records the mismatch without disclosing it and follows the configured approval mode", async () => {
  const manual = fixture(false);
  await expect(manual.rules.receive(1, message, signedAt)).resolves.toEqual({
    refId,
    status: "pending",
  });
  expect(manual.inbox).toHaveBeenCalledWith(message, false, undefined);
  const demo = fixture(true);
  await expect(demo.rules.receive(1, message, signedAt)).resolves.toMatchObject(
    {
      refId,
      status: "approved",
      attestation: { beneficiary: recipient },
    },
  );
  expect(demo.inbox).toHaveBeenCalledWith(
    message,
    false,
    expect.objectContaining({ status: "approved" }),
  );
});
