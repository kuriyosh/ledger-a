import assert from "node:assert/strict";
import {
  type Address,
  decodeFunctionData,
  type Hex,
  type PublicClient,
  parseAbi,
} from "viem";
import { ledgerForwarderAbi } from "../packages/abis/src/index.ts";
import { requestId } from "../packages/shared/src/intent.ts";
import { api, treasuryStatus, waitFor } from "./support.ts";

type Swap = {
  id: string;
  requestId: string;
  status: string;
  rate: string;
  txHash: Hex | null;
  errorCode: string | null;
  quote: {
    maker: Address;
    taker: Address;
    expiry: number;
    makerToken: Address;
    takerToken: Address;
  };
};
export async function verifySwaps(
  client: PublicClient,
  user: { address: Address; token: string },
  otherToken: string,
) {
  const bank = "vasp-a";
  const token = user.token;
  const overview = () =>
    api<{ settings: { rate: string }; swaps: Swap[] }>(bank, "/v1/admin/swaps");
  const rate = (rate: string) =>
    api(bank, "/v1/admin/swaps/settings", { body: { enabled: true, rate } });
  const quote = (reverse = false) =>
    api<{ quoteId: string; sellAmount: string; rate: string }>(
      bank,
      "/v1/me/swaps/quote",
      {
        token,
        body: reverse
          ? { sellToken: "tUSD", buyToken: "tJPY", buyAmount: "750000" }
          : { sellToken: "tJPY", buyToken: "tUSD", buyAmount: "5000" },
      },
    );
  const submit = (quoteId: string, id = requestId(), status = 202) =>
    api<Swap>(bank, "/v1/me/swaps", {
      token,
      body: { quoteId, requestId: id },
      status,
    });
  const decide = (id: string, action: string, status = 200) =>
    api<Swap>(bank, `/v1/admin/swaps/${id}/${action}`, {
      method: "POST",
      status,
    });
  const cancel = (id: string, session = token, status = 200) =>
    api<Swap>(bank, `/v1/me/swaps/${id}/cancel`, {
      token: session,
      method: "POST",
      status,
    });
  const balances = () =>
    api<{ tUSD: string; tJPY: string }>(bank, "/v1/me/balances", { token });
  const initial = await treasuryStatus("a");
  const before = await balances();
  const old = await quote();
  await rate("150");
  assert.equal(
    (await api<{ settings: { rate: string } }>("vasp-b", "/v1/admin/swaps"))
      .settings.rate,
    "155.20",
  );
  await submit(old.quoteId, requestId(), 409);
  const cancelled = await submit((await quote()).quoteId);
  await cancel(cancelled.id, otherToken, 404);
  assert.equal((await cancel(cancelled.id)).status, "cancelled");
  await decide(cancelled.id, "approve", 409);
  const rejected = await submit((await quote()).quoteId);
  assert.equal((await decide(rejected.id, "reject")).status, "rejected");
  await cancel(rejected.id, token, 409);
  const offer = await quote();
  assert.equal(offer.sellAmount, "750000");
  const first = await submit(offer.quoteId);
  assert.equal(first.status, "pending");
  assert.equal(first.txHash, null);
  assert.equal(first.quote.maker, initial.address);
  assert.equal(first.quote.taker, user.address);
  assert(Math.abs(first.quote.expiry - Date.now() / 1000 - 600) < 5);
  assert.equal((await submit(offer.quoteId, first.requestId)).id, first.id);
  const excess = await submit((await quote()).quoteId);
  await rate("160");
  assert.equal(
    (await overview()).swaps.find((r) => r.id === first.id)?.rate,
    "150",
  );
  assert.deepEqual(await balances(), before);
  assert.deepEqual((await treasuryStatus("a")).balances, initial.balances);
  async function settle(row: Swap) {
    const reply = await decide(row.id, "approve");
    assert.equal(reply.status, "submitted", JSON.stringify(reply));
    await decide(row.id, "approve", 409);
    await cancel(row.id, token, 409);
    const settled = await waitFor(async () => {
      const state = await api<Swap>(bank, `/v1/me/requests/${row.requestId}`, {
        token,
      });
      assert.notEqual(state.status, "failed", String(state.errorCode));
      if (state.status === "confirmed") return state;
    }, "swap not confirmed");
    assert(settled.txHash);
    const txn = await client.getTransaction({ hash: settled.txHash });
    const decoded = decodeFunctionData({
      abi: ledgerForwarderAbi,
      data: txn.input,
    });
    assert(decoded.functionName === "executeAll");
    const calls = decoded.args[0];
    assert.deepEqual(
      calls.map((c) => c.from),
      [user.address, initial.address, user.address],
    );
    for (const approval of calls.slice(0, 2)) {
      const allowance = await client.readContract({
        address: approval.to,
        abi: parseAbi([
          "function allowance(address,address) view returns (uint256)",
        ]),
        functionName: "allowance",
        args: [approval.from, calls[2].to],
      });
      assert.equal(allowance, 0n);
    }
  }
  await settle(first);
  assert.deepEqual(await balances(), { tJPY: "250000", tUSD: "1005000" });
  assert.deepEqual((await treasuryStatus("a")).balances, {
    tJPY: "750000",
    tUSD: "2451789",
  });
  assert.equal((await decide(excess.id, "approve")).status, "failed");
  await rate("150");
  await settle(await submit((await quote(true)).quoteId));
  assert.deepEqual(await balances(), before);
  assert.deepEqual((await treasuryStatus("a")).balances, initial.balances);
  console.log(
    "Manual swaps: self treasury, rates, decisions, no reservation, atomic settlement and zero allowances passed",
  );
}
