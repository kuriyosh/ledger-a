import { type Address, encodeFunctionData, type Hex, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test } from "vitest";
import { exchangeExecutorAbi, ledgerTokenAbi } from "../../abis/src/index.ts";
import {
  customerAddress,
  forwardId,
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
  customerImplementation: key().address,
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
const account = customerAddress(relay, owner.address);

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
