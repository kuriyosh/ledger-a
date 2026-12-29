import { type Address, encodeFunctionData, type Hex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test } from "vitest";
import {
  exchangeExecutorAbi,
  exchangeRegistryAbi,
  ledgerTokenAbi,
} from "../../abis/src/index.ts";
import {
  forwardId,
  ledgerAddress,
  ledgerSigner,
  signForwardBatch,
  signForwardRequest,
} from "../src/forward-request.ts";
import {
  calldata,
  payloadHash,
  requestId,
  validateCalls,
} from "../src/intent.ts";

const key = () => privateKeyToAccount(generatePrivateKey());
const owner = key();
const relay = {
  exchangeExecutor: key().address,
  exchangeRegistry: key().address,
  ledgerAccountImplementation: key().address,
  mockUsdc: key().address,
  forwarder: key().address,
  tokens: [key().address, key().address],
  gateway: key().address,
  registry: key().address,
  signers: {},
  salt: zeroHash,
};
const chainId = 31337;
const deadline = 2_000_000_000;
const id = requestId();
const account = ledgerAddress(relay, owner.address, 1);

async function check(to: Address, data: Hex, signer = owner, from = account) {
  const request = {
    from,
    to,
    data,
    deadline,
    gas: 850000n,
    value: 0n,
    prevChainHash: zeroHash,
    requestId: forwardId(id),
  };
  const signature = await signForwardRequest(
    signer,
    { chainId, verifyingContract: relay.forwarder },
    request,
  );
  const input = calldata({ ...request, gas: "850000", value: "0", signature });
  return validate(input, from);
}

function validate(input: Hex, from: Address) {
  return validateCalls(
    { chainId, relay },
    {
      intent: {
        sender: from,
        deadline,
        vaspId: 1,
        requestId: id,
        payloadHash: payloadHash(input),
      },
      input,
    },
  );
}

async function inventoryBatch(from: Address, spender = relay.exchangeExecutor) {
  const requests = [...relay.tokens, relay.mockUsdc].map((to) => ({
    from,
    to,
    value: 0n,
    gas: 150000n,
    deadline,
    requestId: forwardId(id),
    prevChainHash: zeroHash,
    data: encodeFunctionData({
      abi: ledgerTokenAbi,
      functionName: "approve",
      args: [spender, 1000n],
    }),
  }));
  requests.push({
    ...requests[0],
    to: relay.exchangeRegistry,
    data: encodeFunctionData({
      abi: exchangeRegistryAbi,
      functionName: "setTerms",
      args: [
        [
          {
            tokenIn: relay.tokens[0],
            tokenOut: relay.mockUsdc,
            rateNumerator: 1n,
            rateDenominator: 150n,
            validUntil: BigInt(deadline),
            isActive: true,
          },
        ],
      ],
    }),
  });
  const signature = await signForwardBatch(
    { address: from, signTypedData: owner.signTypedData },
    { chainId, verifyingContract: relay.forwarder },
    requests,
  );
  return requests.map((r) => ({
    ...r,
    gas: String(r.gas),
    value: "0",
    signature,
  }));
}

test("only treasury clones can approve inventory in the signed terms batch", async () => {
  const treasury = ledgerSigner(relay, owner, 2);
  const from = treasury.address;
  expect(from).not.toBe(account);
  const batch = await inventoryBatch(from);
  await expect(validate(calldata(batch), from)).resolves.toMatchObject({
    role: "inventory",
  });
  for (const other of [account, owner.address, key().address]) {
    await expect(
      validate(calldata(await inventoryBatch(other)), other),
    ).rejects.toThrow();
  }
  await expect(
    validate(calldata(await inventoryBatch(from, key().address)), from),
  ).rejects.toThrow();
  await expect(
    check(batch[2].to, batch[2].data, owner, from),
  ).rejects.toThrow();
  await expect(
    check(relay.exchangeExecutor, exchange(relay.mockUsdc, from), owner, from),
  ).rejects.toThrow();
  batch[2].signature = (await inventoryBatch(account))[0].signature;
  await expect(validate(calldata(batch), from)).rejects.toThrow();
});

test("managed transfers use the customer or treasury address, not the signing EOA", async () => {
  const transfer = encodeFunctionData({
    abi: ledgerTokenAbi,
    functionName: "transfer",
    args: [account, 10n],
  });
  for (const from of [account, ledgerAddress(relay, owner.address, 2)]) {
    await expect(
      check(relay.tokens[0], transfer, owner, from),
    ).resolves.toMatchObject({ role: "transfer" });
    await expect(
      check(relay.mockUsdc, transfer, owner, from),
    ).rejects.toThrow();
  }
  await expect(
    check(relay.tokens[0], transfer, owner, owner.address),
  ).rejects.toThrow();
});

function exchange(tokenIn: Address, payer = account, auth: Hex = "0x") {
  return encodeFunctionData({
    abi: exchangeExecutorAbi,
    functionName: "exchange",
    args: [
      {
        vaspId: 2,
        inventory: key().address,
        payer,
        recipient: payer,
        tokenIn,
        tokenOut: relay.tokens[1],
        exactOutput: false,
        amount: 150n,
        limit: 1n,
        deadline: BigInt(deadline),
        salt: zeroHash,
      },
      auth,
    ],
  });
}

test("binds a single exchange to the registered clone and its signing key", async () => {
  const {
    exchangeExecutor: target,
    tokens: [yen],
    mockUsdc,
  } = relay;
  for (const input of [yen, mockUsdc]) {
    await expect(check(target, exchange(input))).resolves.toMatchObject({
      role: "exchange",
    });
  }
  await expect(check(target, exchange(yen), key())).rejects.toThrow();
  await expect(
    check(target, exchange(yen, owner.address), owner, owner.address),
  ).rejects.toThrow();
  await expect(check(target, exchange(yen, key().address))).rejects.toThrow();
  await expect(
    check(target, exchange(mockUsdc, account, "0x12")),
  ).rejects.toThrow();
  await expect(check(target, exchange(key().address))).rejects.toThrow();
  await expect(
    check(
      yen,
      encodeFunctionData({
        abi: ledgerTokenAbi,
        functionName: "approve",
        args: [target, 150n],
      }),
    ),
  ).rejects.toThrow();
});
