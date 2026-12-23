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
import { signForwardRequest } from "../src/forward-request.ts";
import {
  calldata,
  type ForwardPayload,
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
async function signed(
  owner: LocalAccount,
  to: Address,
  data: Hex,
  nonce: bigint,
) {
  const message = {
    from: owner.address,
    to,
    deadline,
    gas: 300000n,
    value: 0n,
    nonce,
    data,
  };
  const signature = await signForwardRequest(
    owner,
    { chainId: network.chainId, verifyingContract: forwarder },
    message,
  );
  return { ...message, signature, gas: "300000", value: "0" };
}
function approve(amount: bigint) {
  return encodeFunctionData({
    abi: ledgerTokenAbi,
    functionName: "approve",
    args: [swap, amount],
  });
}
function check(calls: ForwardPayload[], makerNonce = "7") {
  const input = calldata(calls);
  return validateCalls(network, {
    intent: {
      sender: taker.address,
      deadline,
      vaspId: 1,
      vaspSeq: 1,
      requestId: requestId(),
      prevHash: zeroHash,
      payloadHash: payloadHash("3", input, makerNonce),
    },
    input,
    firstNonce: "3",
    makerNonce,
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
  const a = await signed(taker, yen, approve(150n), 3n);
  const b = await signed(maker, usd, approve(1n), 7n);
  const c = await signed(
    taker,
    swap,
    encodeFunctionData({
      abi: atomicSwapAbi,
      functionName: "fill",
      args: [quote, signature],
    }),
    4n,
  );
  await expect(check([a, b, c])).resolves.toMatchObject({
    role: "swap",
    maker: maker.address,
  });
  await expect(check([a, b, c], "8")).rejects.toThrow();
  await expect(check([a, c, b])).rejects.toThrow();
  await expect(check([a, b])).rejects.toThrow();
  await expect(
    check([a, await signed(maker, usd, approve(2n), 7n), c]),
  ).rejects.toThrow();
  await expect(
    check([a, await signed(account(), usd, approve(1n), 7n), c]),
  ).rejects.toThrow();
  await expect(
    check([a, await signed(maker, yen, approve(1n), 7n), c]),
  ).rejects.toThrow();
});
