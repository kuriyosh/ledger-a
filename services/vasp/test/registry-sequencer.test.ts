import { rawSequencer as registrySequencer } from "@ledgera/shared/sequencer";
import { zeroHash } from "viem";
import { expect, test, vi } from "vitest";

const intent = { txHash: zeroHash, rawTx: "0x02" } as const;
const receipt = { seq: "5", txHash: intent.txHash, forwardStatus: "queued" };
const rejection = (reason: string) =>
  Response.json({ error: { data: { reason } } });
function fixture(...responses: Response[]) {
  const send = vi.fn<typeof fetch>();
  for (const response of responses) send.mockResolvedValueOnce(response);
  return registrySequencer("http://127.0.0.1:18545", send);
}

test("reports nonce consumption separately from a known Sequencer rejection", async () => {
  const sequencer = fixture(
    rejection("NONCE_TOO_LOW"),
    rejection("SENDER_NOT_ALLOWED"),
    Response.json(null, { status: 404 }),
  );
  await expect(sequencer.submit(intent)).resolves.toBe("nonce_used");
  await expect(sequencer.submit(intent)).resolves.toBe("rejected");
});

test("checks both transaction hashes before accepting the receipt", async () => {
  const other = `0x${"1".repeat(64)}`;
  const sequencer = fixture(
    Response.json({ result: { txHash: intent.txHash, receipt } }),
    Response.json({ result: { txHash: other, receipt } }),
    Response.json({
      result: { txHash: intent.txHash, receipt: { ...receipt, txHash: other } },
    }),
  );
  await expect(sequencer.submit(intent)).resolves.toBe("accepted");
  for (let i = 0; i < 2; i++)
    await expect(sequencer.submit(intent)).rejects.toMatchObject({
      code: "SEQUENCER_UNAVAILABLE",
    });
});

test.each([
  ["queued", "accepted"],
  ["forwarded", "accepted"],
  ["rejected", "rejected"],
])(
  "checks a duplicate against the %s receipt",
  async (forwardStatus, expected) => {
    const sequencer = fixture(
      rejection("DUPLICATE_TX"),
      Response.json({ ...receipt, forwardStatus }),
    );
    await expect(sequencer.submit(intent)).resolves.toBe(expected);
  },
);

test("does not infer rejection from an unavailable duplicate receipt", async () => {
  const sequencer = fixture(
    rejection("DUPLICATE_TX"),
    Response.json(null, { status: 404 }),
  );
  await expect(sequencer.submit(intent)).rejects.toMatchObject({
    code: "SEQUENCER_UNAVAILABLE",
  });
});

test("checks the archive before treating a state-dependent retry failure as definitive", async () => {
  const sequencer = fixture(
    rejection("MAX_FEE_TOO_LOW"),
    Response.json({ ...receipt, forwardStatus: "forwarded" }),
  );
  await expect(sequencer.submit(intent)).resolves.toBe("accepted");
});
