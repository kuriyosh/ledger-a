import assert from "node:assert/strict";
import {
  type Address,
  decodeFunctionData,
  type Hex,
  type PublicClient,
} from "viem";
import {
  exchangeExecutorAbi,
  ledgerForwarderAbi,
  managedCurrencyAbi,
} from "../packages/abis/src/index.ts";
import { requestId } from "../packages/shared/src/intent.ts";
import { api, treasuryStatus, waitFor } from "./support.ts";

type User = { address: Address; token: string };
type Swap = {
  id: string;
  requestId: string;
  status: string;
  txHash: Hex;
  errorCode: string;
  settledIn: string;
  settledOut: string;
  quote: { maker: Address; taker: Address; recipient: Address };
};
const settings = (bank: string, rate: string, enabled = true) =>
  api(bank, "/v1/admin/swaps/settings", {
    body: {
      enabled,
      rate,
      allowance: enabled ? "10000000" : "0",
      requestId: requestId(),
    },
  });
const offer = (user: User, body: object, status = 201) =>
  api<{ quoteId: string; buyAmount: string; sellAmount: string }>(
    "vasp-a",
    "/v1/me/swaps/quote",
    { body, token: user.token, status },
  );
const submit = (user: User, quoteId: string, id = requestId(), status = 202) =>
  api<Swap>("vasp-a", "/v1/me/swaps", {
    body: { quoteId, requestId: id },
    token: user.token,
    status,
  });
const balances = (user: User, bank = "vasp-a") =>
  api<{ tJPY: string; tUSD: string; mockUsdc: string }>(
    bank,
    "/v1/me/balances",
    { token: user.token },
  );
function settle(user: User, row: Swap, status = "confirmed") {
  return waitFor(async () => {
    const result = await api<Swap>(
      "vasp-a",
      `/v1/me/requests/${row.requestId}`,
      { token: user.token },
    );
    if (result.status === status) return result;
    assert.equal(result.status, "submitted", result.errorCode ?? result.status);
  }, "Exchange did not settle");
}

export async function verifySwaps(
  client: PublicClient,
  user: User,
  otherToken: string,
) {
  const before = await balances(user);
  const initial = await treasuryStatus("a");
  const input = {
    sellToken: "tJPY",
    buyToken: "tUSD",
    buyAmount: "5000",
    vaspId: 1,
  };
  await offer(user, input, 409);
  await settings("vasp-a", "150");
  const excess = await offer(user, { ...input, buyAmount: "10000" });
  const unfunded = await settle(
    user,
    await submit(user, excess.quoteId),
    "failed",
  );
  assert.equal(unfunded.errorCode, "INSUFFICIENT_AVAILABLE_BALANCE");
  assert.equal(unfunded.txHash, null);
  const stale = await offer(user, input);
  assert.equal(stale.sellAmount, "750000");
  await settings("vasp-a", "160");
  const rejected = await settle(
    user,
    await submit(user, stale.quoteId),
    "failed",
  );
  assert.equal(rejected.errorCode, "QUOTE_CHANGED");
  assert.deepEqual(await balances(user), before);
  const improved = await offer(user, input);
  await settings("vasp-a", "150");
  await submit(
    { ...user, token: otherToken },
    improved.quoteId,
    requestId(),
    404,
  );
  const first = await submit(user, improved.quoteId);
  assert.equal(first.status, "submitted");
  assert.equal(first.quote.maker, initial.address);
  assert.equal(first.quote.taker, user.address);
  assert.equal(
    (await submit(user, improved.quoteId, first.requestId)).id,
    first.id,
  );
  const settled = await settle(user, first);
  assert.equal(settled.settledIn, "750000");
  assert.equal(settled.settledOut, "5000");
  const tx = await client.getTransaction({ hash: settled.txHash });
  const decoded = decodeFunctionData({
    abi: ledgerForwarderAbi,
    data: tx.input,
  });
  assert(decoded.functionName === "execute");
  assert.equal(decoded.args[0].from, user.address);
  const command = decoded.args[0];
  const action = decodeFunctionData({
    abi: exchangeExecutorAbi,
    data: command.data,
  });
  assert.equal(action.functionName, "exchange");
  assert.equal(action.args[1], command.prevChainHash);
  const tokenIn = action.args[0].tokenIn;
  assert.equal(
    await client.readContract({
      address: tokenIn,
      abi: managedCurrencyAbi,
      functionName: "authorizationState",
      args: [user.address, command.requestId],
    }),
    true,
  );
  assert.equal(
    await client.readContract({
      address: tokenIn,
      abi: managedCurrencyAbi,
      functionName: "allowance",
      args: [user.address, command.to],
    }),
    0n,
  );
  assert.deepEqual(await balances(user), {
    tJPY: "250000",
    tUSD: "1005000",
    mockUsdc: "0",
  });
  const reverse = await offer(user, {
    sellToken: "tUSD",
    buyToken: "tJPY",
    sellAmount: "5000",
  });
  await settle(user, await submit(user, reverse.quoteId));
  assert.deepEqual(await balances(user), before);
  assert.deepEqual((await treasuryStatus("a")).balances, initial.balances);
  console.log(
    "Automatic exchange: exact input/output, signed limits, rate improvement and managed debits without allowance passed",
  );
}

export async function verifyExchangeTransfer(a: User, b: User) {
  await settings("vasp-b", "150");
  const q = await offer(a, {
    sellToken: "tUSD",
    buyToken: "tJPY",
    sellAmount: "10",
    vaspId: 2,
    recipient: b.address,
    beneficiaryName: {
      primaryIdentifier: "RaftPrivacyTest",
      secondaryIdentifier: "Test",
    },
  });
  const row = await submit(a, q.quoteId);
  assert.equal(row.quote.maker, (await treasuryStatus("b")).address);
  const ref = await waitFor(async () => {
    const { messages } = await api<{
      messages: { refId: Hex; requestId: string; status: string }[];
    }>("vasp-b", "/v1/admin/travel-rule?direction=in");
    return messages.find(
      (m) => m.requestId === row.requestId && m.status === "pending",
    )?.refId;
  }, "Exchange approval was not requested");
  assert.equal((await balances(a)).tUSD, "970000");
  await api("vasp-b", `/v1/admin/travel-rule/${ref}/approve`, {
    method: "POST",
  });
  const done = await settle(a, row);
  assert.equal(done.settledOut, "1500");
  assert.equal((await balances(b, "vasp-b")).tJPY, "1001500");
  assert.equal((await balances(a)).tUSD, "969990");
  await waitFor(async () => {
    const { messages } = await api<{ messages: { refId: Hex; txHash: Hex }[] }>(
      "vasp-a",
      "/v1/admin/travel-rule?direction=out",
    );
    return messages.some((m) => m.refId === ref && m.txHash === done.txHash)
      ? true
      : undefined;
  }, "Exchange approval was not reconciled");
  console.log(
    "Exchange transfer through another VASP, beneficiary approval and reconciliation passed",
  );
}

export async function verifyExternal(a: User) {
  const before = await balances(a);
  const buy = await offer(a, {
    sellToken: "mockUsdc",
    buyToken: "tUSD",
    sellAmount: "100",
  });
  await settle(a, await submit(a, buy.quoteId));
  assert.equal((await balances(a)).mockUsdc, "0");
  const sell = await offer(a, {
    sellToken: "tUSD",
    buyToken: "mockUsdc",
    buyAmount: "100",
  });
  await settle(a, await submit(a, sell.quoteId));
  assert.deepEqual(await balances(a), before);
  await api("vasp-a", "/v1/me/transfers", {
    token: a.token,
    body: { token: "mockUsdc", amount: "1", toAddress: a.address },
    status: 400,
  });
  await settings("vasp-a", "150", false);
  await offer(
    a,
    { sellToken: "mockUsdc", buyToken: "tUSD", sellAmount: "100" },
    409,
  );
  console.log(
    "ERC-3009, inventory allowance, terms deactivation and standalone transfer rejection passed",
  );
}
