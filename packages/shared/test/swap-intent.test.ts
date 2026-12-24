import {
  type Address,
  encodeFunctionData,
  type Hex,
  type LocalAccount,
  zeroAddress,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test } from "vitest";
import { atomicSwapAbi, ledgerTokenAbi } from "../../abis/src/index.ts";
import { forwardId, signForwardBatch } from "../src/forward-request.ts";
import {
  calldata,
  payloadHash,
  requestId,
  validateCalls,
} from "../src/intent.ts";
import { signQuote } from "../src/quote.ts";

const account = () => privateKeyToAccount(generatePrivateKey());
const maker = account(),
  taker = account();
const swap = account().address,
  forwarder = account().address;
const [yen, usd] = [account().address, account().address];
const network = {
  chainId: 31337,
  relay: {
    swap,
    forwarder,
    tokens: [yen, usd],
    gateway: zeroAddress,
    registry: zeroAddress,
    signers: {},
    salt: zeroHash,
  },
};
const deadline = 2_000_000_000;
const id = requestId();
function command(owner: LocalAccount, to: Address, data: Hex) {
  return {
    from: owner.address,
    to,
    deadline,
    gas: 300000n,
    value: 0n,
    prevChainHash: zeroHash,
    requestId: forwardId(id),
    data,
  };
}
function approve(amount: bigint) {
  return encodeFunctionData({
    abi: ledgerTokenAbi,
    functionName: "approve",
    args: [swap, amount],
  });
}
async function check(calls: ReturnType<typeof command>[], tamper = false) {
  const domain = { chainId: network.chainId, verifyingContract: forwarder };
  const signed = await Promise.all(
    calls.map(async (call, index) => ({
      ...call,
      gas: String(call.gas),
      value: "0",
      signature: await signForwardBatch(
        index === 1 ? maker : taker,
        domain,
        calls,
      ),
    })),
  );
  if (tamper) signed[0].data = approve(1n);
  const input = calldata(signed);
  return validateCalls(network, {
    intent: {
      sender: taker.address,
      deadline,
      vaspId: 1,
      requestId: id,
      payloadHash: payloadHash(input),
    },
    input,
  });
}

test("only permits the quoted treasury approval between the customer's two signed calls", async () => {
  const quote = {
    maker: maker.address,
    taker: taker.address,
    makerToken: usd,
    takerToken: yen,
    makerAmount: 1n,
    takerAmount: 150n,
    nonce: 5n,
    expiry: BigInt(deadline),
  };
  const signature = await signQuote(
    maker,
    { chainId: network.chainId, verifyingContract: swap },
    quote,
  );
  const a = command(taker, yen, approve(150n));
  const b = command(maker, usd, approve(1n));
  const c = command(
    taker,
    swap,
    encodeFunctionData({
      abi: atomicSwapAbi,
      functionName: "fill",
      args: [quote, signature],
    }),
  );
  await expect(check([a, b, c])).resolves.toMatchObject({
    role: "swap",
    maker: maker.address,
  });
  await expect(check([a, b, c], true)).rejects.toThrow();
  await expect(check([a, c, b])).rejects.toThrow();
  await expect(check([a, b])).rejects.toThrow();
  await expect(
    check([a, command(maker, usd, approve(2n)), c]),
  ).rejects.toThrow();
  await expect(
    check([a, command(account(), usd, approve(1n)), c]),
  ).rejects.toThrow();
  await expect(
    check([a, command(maker, yen, approve(1n)), c]),
  ).rejects.toThrow();
});
