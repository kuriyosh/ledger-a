import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
  parseAbi,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  type Deployment,
  deploymentSchema,
} from "../../packages/config/src/deployment.ts";

const opRegistry = "0x4200000000000000000000000000000000000700";
const proxyAdmin = "0x4200000000000000000000000000000000000018";
const opAdmin = {
  abi: parseAbi([
    "function upgradeAndCall(address,address,bytes)",
    "function transferOwnership(address)",
    "function owner() view returns(address)",
  ]),
};

export async function initialize(
  dir: string,
  op?: { chainId: number; adminKey: Hex; genesisHash: Hex },
) {
  await mkdir(dir, { mode: 0o700 });
  const roles: string[] = [];
  function account(name: string) {
    const key = generatePrivateKey();
    const { address } = privateKeyToAccount(key);
    roles.push(`${name}_PRIVATE_KEY=${key}`, `${name}_ADDRESS=${address}`);
    return address;
  }
  const admin = op
    ? privateKeyToAccount(op.adminKey).address
    : account("ADMIN");
  const gateway = account("GATEWAY");
  const signers: Record<string, Address> = {};
  const relayers = [
    admin,
    gateway,
    account("ISSUER"),
    ...[1, 2, 3].map((id) => account(`CONSORTIUM_${id}`)),
  ];
  const secrets = [
    "POSTGRES_PASSWORD",
    "AUDITOR_ADMIN_TOKEN",
    "DEMO_ADMIN_TOKEN",
    "CONSORTIUM_ADMIN_TOKEN",
  ];
  for (const [index, bank] of ["A", "B"].entries()) {
    const prefix = `VASP_${bank}`;
    account(`${prefix}_ADMIN`);
    signers[String(index + 1)] = account(`${prefix}_ORDER`);
    account(`${prefix}_SIGNER`);
    account(`${prefix}_TREASURY`);
    secrets.push(
      `${prefix}_ADMIN_TOKEN`,
      `${prefix}_INTENT_AUDIT_KEY`,
      `${prefix}_GATEWAY_KEY`,
      `${prefix}_DEMO_KEY`,
      `${prefix}_AUDITOR_KEY`,
      `${prefix}_KEY_ENCRYPTION_KEY`,
    );
  }
  for (const name of secrets)
    roles.push(`${name}=${randomBytes(32).toString("hex")}`);
  await writeFile(join(dir, "roles.env"), `${roles.join("\n")}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  const key = generatePrivateKey();
  const registry = op
    ? opRegistry
    : getContractAddress({ from: admin, nonce: 1n });
  const genesis = {
    chainId: op?.chainId ?? 202611,
    ...(op && {
      opGenesis: op.genesisHash,
      receiptLog: getContractAddress({ from: admin, nonce: 11n }),
    }),
    gasLimit: 60000000,
    relayers,
    relay: {
      gateway,
      signers,
      registry,
      tokens: [5n, 6n].map((nonce) =>
        getContractAddress({ from: admin, nonce }),
      ),
      exchangeRegistry: getContractAddress({ from: admin, nonce: 8n }),
      exchangeExecutor: getContractAddress({ from: admin, nonce: 9n }),
      mockUsdc: getContractAddress({ from: admin, nonce: 10n }),
      customerImplementation: getContractAddress({
        from: admin,
        nonce: op ? 12n : 11n,
      }),
      forwarder: getContractAddress({ from: admin, nonce: 4n }),
      salt: `0x${randomBytes(32).toString("hex")}` as Hex,
    },
    receiptSigner: privateKeyToAccount(key).address,
    registry,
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
export async function deploy(dir: string, url: string, opAdminKey?: Hex) {
  const env = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
  const address = (name: string) => getAddress(env[`${name}_ADDRESS`] ?? "");
  const admin = privateKeyToAccount(
    opAdminKey ?? (env.ADMIN_PRIVATE_KEY as Hex),
  );
  const { chainId, receiptSigner, registry, relay, opGenesis, receiptLog } =
    JSON.parse(await readFile(join(dir, "genesis.json"), "utf8"));
  const client = createPublicClient({
    transport: http(url, { retryCount: 0 }),
    cacheTime: 0,
  });
  assert.equal(await client.getChainId(), chainId);
  assert.equal(Boolean(opGenesis), Boolean(opAdminKey));
  if (opGenesis) {
    assert.equal((await client.getBlock({ blockNumber: 0n })).hash, opGenesis);
    assert(
      await client.getCode({ address: opRegistry }),
      "Missing OP registry proxy",
    );
  }
  const constructors = await Promise.all(
    [
      "KycRegistry",
      "ERC1967Proxy",
      "GnosisSafeL2",
      "InitializedSafeProxy",
      "LedgerForwarder",
      "LedgerToken",
      "CurrencyRegistry",
      "ExchangeRegistry",
      "ExchangeExecutor",
      "MockUSDC",
    ].map(artifact),
  );
  const [
    kyc,
    proxy,
    safe,
    safeProxy,
    forwarder,
    token,
    currency,
    market,
    executor,
    external,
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
    contract: { abi: Abi },
    functionName: string,
    ...args: unknown[]
  ) {
    plan.push({
      to,
      data: encodeFunctionData({ abi: contract.abi, functionName, args }),
      gas: 750000n,
    });
  }
  const implementation = create(kyc, relay.forwarder);
  const init = encodeFunctionData({
    abi: kyc.abi,
    functionName: "initialize",
    args: [admin.address],
  });
  const kycRegistry = opGenesis
    ? opRegistry
    : create(proxy, implementation, init);
  if (opGenesis)
    call(
      proxyAdmin,
      opAdmin,
      "upgradeAndCall",
      opRegistry,
      implementation,
      init,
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
  const ledgerForwarder = create(forwarder, registry, relay.gateway);
  assert.equal(ledgerForwarder, relay.forwarder);
  const tJPY = create(
    token,
    "Test Yen",
    "tJPY",
    registry,
    ledgerForwarder,
    admin.address,
  );
  const tUSD = create(
    token,
    "Test Dollar",
    "tUSD",
    registry,
    ledgerForwarder,
    admin.address,
  );
  const currencyRegistry = create(currency, registry);
  const exchangeRegistry = create(market, currencyRegistry, ledgerForwarder);
  const exchangeExecutor = create(executor, exchangeRegistry, ledgerForwarder);
  const mockUsdc = create(external, address("ISSUER"), ledgerForwarder);
  assert.deepEqual(
    { exchangeRegistry, exchangeExecutor, mockUsdc },
    {
      exchangeRegistry: relay.exchangeRegistry,
      exchangeExecutor: relay.exchangeExecutor,
      mockUsdc: relay.mockUsdc,
    },
  );
  if (opGenesis) {
    assert.equal(
      create(await artifact("ReceiptLog"), receiptSigner),
      receiptLog,
    );
  }
  const implementationAccount = create(
    await artifact("CustomerAccount"),
    exchangeExecutor,
  );
  assert.equal(implementationAccount, relay.customerImplementation);
  call(registry, kyc, "enableCustomerAccounts", implementationAccount);
  call(currencyRegistry, currency, "setCurrency", mockUsdc, 2);
  for (const target of [tJPY, tUSD]) {
    call(currencyRegistry, currency, "setCurrency", target, 1);
    call(target, token, "addAgent", address("ISSUER"));
    call(target, token, "transferOwnership", address("ISSUER"));
  }
  call(
    registry,
    kyc,
    "registerVasp",
    0,
    admin.address,
    admin.address,
    "ledgerA Network",
    "",
    0,
  );
  if (opGenesis)
    call(registry, kyc, "registerOperatorAccount", receiptSigner, 0, 4);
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
      3,
    );
  }
  call(registry, kyc, "registerOperatorAccount", relay.gateway, 0, 3);
  for (const account of [address("ISSUER"), ...owners])
    call(registry, kyc, "registerOperatorAccount", account, 0, 4);
  if (opGenesis) call(proxyAdmin, opAdmin, "transferOwnership", consortiumSafe);
  call(registry, kyc, "enableEnforcement");
  call(registry, kyc, "transferConsortium", consortiumSafe);
  const pending = await client.getTransactionCount({
    address: admin.address,
    blockTag: "pending",
  });
  const hashes: Hex[] = [];
  if (opGenesis && !pending)
    assert.equal(
      await client.readContract({
        address: proxyAdmin,
        abi: opAdmin.abi,
        functionName: "owner",
      }),
      admin.address,
    );
  for (const [nonce, request] of plan.entries()) {
    const raw = await admin.signTransaction({
      ...request,
      nonce,
      chainId,
      type: "eip1559",
      maxFeePerGas: opGenesis ? 5_000_000_000n : 1n,
      maxPriorityFeePerGas: 1n,
    });
    const hash = keccak256(raw);
    hashes.push(hash);
    if (nonce >= pending) {
      assert.equal(
        await client.sendRawTransaction({ serializedTransaction: raw }),
        hash,
      );
    } else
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
        timeout: opGenesis ? 120000 : 30000,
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
  const blocklist = await client.readContract({
    address: kycRegistry,
    abi: kyc.abi,
    functionName: "blocklist",
  });
  const deployment = deploymentSchema.parse({
    environment: opGenesis ? "op" : "raft",
    ...(opGenesis && { bootstrapHash: receipts.at(-1)?.blockHash }),
    receiptLog,
    relay,
    chainId,
    receiptSigner,
    enforcementBlock: Number(receipts.at(-2)?.blockNumber),
    auditStartBlock: opGenesis ? Number(receipts.at(-1)?.blockNumber) + 1 : 1,
    contracts: {
      kycRegistry,
      blocklist,
      ledgerForwarder,
      tJPY,
      tUSD,
      currencyRegistry,
      exchangeRegistry,
      exchangeExecutor,
      mockUsdc,
      consortiumSafe,
    },
    vasps: { network: 0, a: 1, b: 2 },
  });
  if (opGenesis) {
    for (const [height, hash] of new Map(
      receipts.map((r) => [r.blockNumber, r.blockHash]),
    ))
      assert.equal(
        (await client.getBlock({ blockNumber: height })).hash,
        hash,
        "Bootstrap reorganized, rerun l2-bootstrap",
      );
    return deployment;
  }
  await writeFile(
    join(dir, "deployments.json"),
    JSON.stringify(deployment, null, 2),
  );
  return deployment;
}
export async function finalizeOp(
  dir: string,
  url: string,
  deployment: Deployment,
  existing = false,
) {
  const client = createPublicClient({ transport: http(url), cacheTime: 0 });
  const blockNumber = BigInt(deployment.auditStartBlock - 1);
  assert(deployment.environment === "op" && deployment.bootstrapHash);
  const end = Date.now() + 60 * 60 * 1000;
  console.log("Waiting for finalized L2 bootstrap block", blockNumber);
  for (;;) {
    const final = await client.getBlock({ blockTag: "finalized" });
    assert.equal(
      (await client.getBlock({ blockNumber })).hash,
      deployment.bootstrapHash,
      "Bootstrap reorganized, rerun l2-bootstrap",
    );
    if (final.number >= blockNumber) break;
    assert(
      Date.now() < end,
      "Bootstrap not finalized; check batcher and rerun l2-bootstrap",
    );
    await sleep(3000);
  }
  if (existing) return;
  const tmp = join(dir, `deployments.${randomBytes(8).toString("hex")}.tmp`);
  await writeFile(tmp, JSON.stringify(deployment, null, 2), { flag: "wx" });
  try {
    await link(tmp, join(dir, "deployments.json"));
  } finally {
    await rm(tmp);
  }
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
