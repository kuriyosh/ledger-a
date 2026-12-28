import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { createPublicClient, formatEther, http } from "viem";
import { address, required, sepoliaClient } from "./l1.ts";

async function main() {
  const proxy = "http://127.0.0.1:8545";
  const l2 = createPublicClient({ transport: http(proxy) });
  const l1 = await sepoliaClient();
  const rollupResponse = await fetch(`${proxy}/rollup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "optimism_syncStatus",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const status = await rollupResponse.json();
  if (
    !rollupResponse.ok ||
    typeof status.result?.safe_l2?.number !== "number"
  ) {
    throw new Error("Could not read the safe L2 block from op-node");
  }

  const block = await l2.getBlock({ blockTag: "latest" });
  console.table({
    "L1 block": (await l1.getBlockNumber()).toString(),
    "L2 block": block.number.toString(),
    "L2 block time (UTC)": new Date(
      Number(block.timestamp) * 1000,
    ).toISOString(),
    "L2 safe block": status.result.safe_l2.number,
    "L2 finalized block": status.result.finalized_l2.number,
  });

  const rolesFile = "chain/runtime/op/roles.env";
  const accounts = existsSync(rolesFile)
    ? parseEnv(readFileSync(rolesFile, "utf8"))
    : {};
  const roles = [
    "ADMIN",
    "BATCHER",
    ...Object.keys(accounts)
      .filter((key) => key.endsWith("_ADDRESS"))
      .map((key) => key.slice(0, -8)),
  ];
  const rows = await Promise.all(
    roles.map(async (role) => {
      const key = `${role}_ADDRESS`;
      const account = address(accounts[key] ?? required(key));
      const l1Balance = ["ADMIN", "BATCHER"].includes(role)
        ? formatEther(await l1.getBalance({ address: account }))
        : "-";
      return {
        role,
        address: account,
        "Sepolia ETH": l1Balance,
        "L2 ETH": formatEther(await l2.getBalance({ address: account })),
      };
    }),
  );
  console.table(rows);
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.split("\n", 1)[0]
      : "Status check failed",
  );
  process.exitCode = 1;
}
