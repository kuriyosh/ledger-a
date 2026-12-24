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
import {
  exchangeExecutorAbi,
  managedCurrencyAbi,
} from "../../abis/src/index.ts";
import {
  forwardId,
  signForwardBatch,
  signForwardRequest,
} from "../src/forward-request.ts";
import {
  calldata,
  payloadHash,
  requestId,
  validateCalls,
} from "../src/intent.ts";

const account = () => privateKeyToAccount(generatePrivateKey());
const maker = account(),
  taker = account();
const swap = account().address,
  forwarder = account().address;
const [yen, usd] = [account().address, account().address];
const network = {
  chainId: 31337,
  relay: {
    exchangeExecutor: swap,
    exchangeRegistry: account().address,
    mockUsdc: account().address,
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
    prevChainHash: zeroHash as Hex,
    requestId: forwardId(id),
    data,
  };
}
function approve(amount: bigint) {
  return encodeFunctionData({
    abi: managedCurrencyAbi,
    functionName: "approve",
    args: [swap, amount],
  });
}
async function check(calls: ReturnType<typeof command>[], tamper = false) {
  const domain = { chainId: network.chainId, verifyingContract: forwarder };
  const signed = await Promise.all(
    calls.map(async (call) => ({
      ...call,
      gas: String(call.gas),
      value: "0",
      signature:
        calls.length === 1
          ? await signForwardRequest(taker, domain, call)
          : await signForwardBatch(taker, domain, calls),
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

test("binds the managed debit to its VASP predecessor without an approval batch", async () => {
  const order = {
    vaspId: 2,
    inventory: maker.address,
    payer: taker.address,
    recipient: taker.address,
    tokenIn: yen,
    tokenOut: usd,
    exactOutput: false,
    amount: 150n,
    limit: 1n,
    deadline: BigInt(deadline),
    salt: zeroHash,
  };
  const a = command(taker, yen, approve(150n));
  const b = command(
    taker,
    swap,
    encodeFunctionData({
      abi: exchangeExecutorAbi,
      functionName: "exchange",
      args: [order, zeroHash],
    }),
  );
  const c = command(taker, yen, approve(0n));
  await expect(check([b])).resolves.toMatchObject({ role: "exchange" });
  await expect(check([b], true)).rejects.toThrow();
  for (const calls of [
    [a, b, c],
    [
      {
        ...b,
        prevChainHash:
          "0x1111111111111111111111111111111111111111111111111111111111111111" as const,
      },
    ],
    [a, c, b],
    [a, b],
    [a, b, a],
    [command(taker, yen, approve(151n)), b, c],
    [a, b, command(taker, usd, approve(0n))],
    [a, command(maker, swap, b.data), c],
  ])
    await expect(check(calls)).rejects.toThrow();
});
