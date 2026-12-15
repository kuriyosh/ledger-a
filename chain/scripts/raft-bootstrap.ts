import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  type Abi,
  type Address,
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  type Hex,
  http,
  keccak256,
  zeroAddress,
} from "viem";
import {
  english,
  generateMnemonic,
  generatePrivateKey,
  privateKeyToAccount,
} from "viem/accounts";
import { deploymentSchema } from "../../packages/config/src/deployment.ts";
import { generateAccounts } from "./derive-accounts.ts";

export async function initialize(dir: string) {
  await mkdir(dir, { mode: 0o700 });
  const accounts = await generateAccounts(
    generateMnemonic(english),
    join(dir, "roles.env"),
  );
  await appendFile(
    join(dir, "roles.env"),
    `POSTGRES_PASSWORD=${randomBytes(32).toString("hex")}\nAUDITOR_ADMIN_TOKEN=${randomBytes(32).toString("hex")}\n`,
  );
  const relayers = accounts
    .filter(({ name }) =>
      [
        "ADMIN",
        "VASP_A_ADMIN",
        "VASP_B_ADMIN",
        "RELAYER_A",
        "RELAYER_B",
        "ISSUER",
        "CONSORTIUM_1",
        "CONSORTIUM_2",
        "CONSORTIUM_3",
      ].includes(name),
    )
    .map((a) => a.address);
  const key = generatePrivateKey();
  const genesis = {
    chainId: 202611,
    gasLimit: 60000000,
    relayers,
    receiptSigner: privateKeyToAccount(key).address,
    registry: getContractAddress({ from: relayers[0], nonce: 1n }),
  };
  await writeFile(join(dir, "receipt.key"), key, { mode: 0o600, flag: "wx" });
  await writeFile(join(dir, "genesis.json"), JSON.stringify(genesis, null, 2), {
    flag: "wx",
  });
  return genesis;
}
async function artifact(name: string) {
  const { abi, bytecode }: { abi: Abi; bytecode: { object: Hex } } = JSON.parse(
    await readFile(`contracts/out/${name}.sol/${name}.json`, "utf8"),
  );
  return { abi, bytecode: bytecode.object };
}
export async function deploy(dir: string, url: string) {
  const env = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
  const address = (name: string) => getAddress(env[`${name}_ADDRESS`] ?? "");
  const admin = privateKeyToAccount(env.ADMIN_PRIVATE_KEY as Hex);
  const { chainId, receiptSigner, registry } = JSON.parse(
    await readFile(join(dir, "genesis.json"), "utf8"),
  );
  const client = createPublicClient({
    transport: http(url, { retryCount: 0 }),
    cacheTime: 0,
  });
  assert.equal(await client.getChainId(), chainId);
  const constructors = await Promise.all(
    [
      "KycRegistry",
      "ERC1967Proxy",
      "GnosisSafeL2",
      "InitializedSafeProxy",
      "LedgerForwarder",
      "TravelRuleCompliance",
      "LedgerToken",
      "AtomicSwap",
      "DepositProbe",
    ].map(artifact),
  );
  const [
    kyc,
    proxy,
    safe,
    safeProxy,
    forwarder,
    compliance,
    token,
    swap,
    probe,
  ] = constructors;
  const plan: { data: Hex; to?: Address; gas: bigint }[] = [];
  function create(contract: typeof kyc, ...args: unknown[]) {
    const address = getContractAddress({
      from: admin.address,
      nonce: BigInt(plan.length),
    });
    plan.push({
      data: encodeDeployData({ ...contract, args }),
      gas: 10000000n,
    });
    return address;
  }
  function call(
    to: Address,
    contract: typeof kyc,
    functionName: string,
    ...args: unknown[]
  ) {
    plan.push({
      to,
      data: encodeFunctionData({ abi: contract.abi, functionName, args }),
      gas: 750000n,
    });
  }
  const kycRegistry = create(
    proxy,
    create(kyc),
    encodeFunctionData({
      abi: kyc.abi,
      functionName: "initialize",
      args: [admin.address],
    }),
  );
  assert.equal(kycRegistry, registry);
  const owners = [1, 2, 3].map((i) => address(`CONSORTIUM_${i}`));
  const consortiumSafe = create(
    safeProxy,
    create(safe),
    encodeFunctionData({
      abi: safe.abi,
      functionName: "setup",
      args: [
        owners,
        2n,
        zeroAddress,
        "0x",
        zeroAddress,
        zeroAddress,
        0n,
        zeroAddress,
      ],
    }),
  );
  const ledgerForwarder = create(forwarder, registry);
  const travelRuleCompliance = create(compliance, registry, admin.address);
  const tJPY = create(
    token,
    "Test Yen",
    "tJPY",
    registry,
    travelRuleCompliance,
    ledgerForwarder,
    admin.address,
  );
  const tUSD = create(
    token,
    "Test Dollar",
    "tUSD",
    registry,
    travelRuleCompliance,
    ledgerForwarder,
    admin.address,
  );
  const atomicSwap = create(swap, ledgerForwarder, admin.address);
  const depositProbe = create(probe);
  for (const target of [tJPY, tUSD]) {
    call(travelRuleCompliance, compliance, "bindToken", target);
    call(atomicSwap, swap, "setSupportedToken", target, true);
    call(target, token, "addAgent", address("ISSUER"));
    call(target, token, "transferOwnership", address("ISSUER"));
  }
  call(
    travelRuleCompliance,
    compliance,
    "transferOwnership",
    address("ISSUER"),
  );
  call(
    registry,
    kyc,
    "registerVasp",
    0,
    admin.address,
    admin.address,
    "ledgerA Network",
    "",
  );
  for (const [i, name] of ["A", "B"].entries()) {
    call(
      registry,
      kyc,
      "registerVasp",
      i + 1,
      address(`VASP_${name}_ADMIN`),
      address(`VASP_${name}_SIGNER`),
      `VASP ${name}`,
      `http://vasp-${name.toLowerCase()}:${8621 + i}`,
    );
    call(
      registry,
      kyc,
      "registerOperatorAccount",
      address(`RELAYER_${name}`),
      i + 1,
      3,
    );
  }
  for (const account of [address("ISSUER"), ...owners])
    call(registry, kyc, "registerOperatorAccount", account, 0, 4);
  call(registry, kyc, "enableEnforcement");
  call(registry, kyc, "transferConsortium", consortiumSafe);
  const pending = await client.getTransactionCount({
    address: admin.address,
    blockTag: "pending",
  });
  const hashes: Hex[] = [];
  for (const [nonce, request] of plan.entries()) {
    const raw = await admin.signTransaction({
      ...request,
      nonce,
      chainId,
      type: "eip1559",
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    });
    const hash = keccak256(raw);
    hashes.push(hash);
    if (nonce >= pending)
      assert.equal(
        await client.sendRawTransaction({ serializedTransaction: raw }),
        hash,
      );
    else
      assert.equal(
        (await client.getTransaction({ hash })).hash,
        hash,
        "Existing bootstrap differs",
      );
  }
  const receipts = await Promise.all(
    hashes.map((hash) =>
      client.waitForTransactionReceipt({
        hash,
        pollingInterval: 250,
        timeout: 30000,
      }),
    ),
  );
  for (const [i, result] of receipts.entries())
    assert.equal(result.status, "success", `Bootstrap failed at ${i}`);
  assert.equal(
    await client.readContract({
      address: registry,
      abi: kyc.abi,
      functionName: "consortium",
    }),
    consortiumSafe,
  );
  const deployment = deploymentSchema.parse({
    environment: "raft",
    chainId,
    receiptSigner,
    enforcementBlock: Number(receipts.at(-2)?.blockNumber),
    auditStartBlock: 1,
    contracts: {
      kycRegistry,
      ledgerForwarder,
      travelRuleCompliance,
      tJPY,
      tUSD,
      atomicSwap,
      depositProbe,
      consortiumSafe,
      receiptLog: zeroAddress,
    },
    vasps: { network: 0, a: 1, b: 2 },
  });
  await writeFile(
    join(dir, "deployments.json"),
    JSON.stringify(deployment, null, 2),
  );
  return deployment;
}
if (import.meta.main) {
  const dir = "chain/runtime/raft";
  if (process.argv[2] === "init") {
    await mkdir("chain/runtime", { recursive: true });
    await initialize(dir);
  } else {
    assert.equal(process.argv[2], "deploy");
    await deploy(dir, "http://127.0.0.1:18545");
  }
}
