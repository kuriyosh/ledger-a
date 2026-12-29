import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  keccak256,
  zeroHash,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { kycRegistryAbi } from "../../packages/abis/src/index.ts";
import type { Deployment } from "../../packages/config/src/deployment.ts";
import {
  forwardId,
  ledgerAddress,
  signForwardRequest,
} from "../../packages/shared/src/forward-request.ts";
import {
  calldata,
  digest,
  type IntentState,
  intentRpc,
  payloadHash,
  requestId,
  sign,
  validateCalls,
} from "../../packages/shared/src/intent.ts";
import { feeCap } from "../../packages/shared/src/op-fee.ts";
import type { startNode } from "../execution/node.ts";
export async function checkRelay(
  dir: string,
  url: string,
  deployment: Deployment,
  instance: Awaited<ReturnType<typeof startNode>>,
) {
  const env = parseEnv(await readFile(join(dir, "roles.env"), "utf8"));
  const admin = privateKeyToAccount(env.VASP_A_ADMIN_PRIVATE_KEY as Hex);
  const gateway = privateKeyToAccount(env.GATEWAY_PRIVATE_KEY as Hex);
  const order = privateKeyToAccount(env.VASP_A_ORDER_PRIVATE_KEY as Hex);
  const { ledgerForwarder, kycRegistry } = deployment.contracts;
  const signer = getAddress(env.VASP_A_TREASURY_ADDRESS ?? "");
  const treasury = ledgerAddress(deployment.relay, signer, 2);
  const call = intentRpc(url);
  const id = requestId();
  const message = {
    from: admin.address,
    to: kycRegistry,
    value: 0n,
    gas: 400000n,
    prevChainHash: zeroHash,
    requestId: forwardId(id),
    deadline: Math.floor(Date.now() / 1000) + 120,
    data: encodeFunctionData({
      abi: kycRegistryAbi,
      functionName: "registerLedgerAccount",
      args: [signer, 2, 0n],
    }),
  };
  const signature = await signForwardRequest(
    admin,
    { chainId: deployment.chainId, verifyingContract: ledgerForwarder },
    message,
  );
  const payload = {
    from: message.from,
    prevChainHash: message.prevChainHash,
    requestId: message.requestId,
    to: message.to,
    deadline: message.deadline,
    gas: String(message.gas),
    value: "0",
    data: message.data,
    signature,
  };
  const input = calldata(payload);
  const intent = {
    vaspId: 1,
    requestId: id,
    sender: admin.address,
    deadline: message.deadline,
    payloadHash: payloadHash(input),
  };
  async function register(row: typeof intent) {
    const intentHash = digest(deployment, "RelayRequest", row);
    const proof = {
      intent: row,
      intentHash,
      signature: await sign(order, intentHash),
      ackSignature: await sign(
        gateway,
        digest(deployment, "GatewayAck", { intentHash }),
      ),
    };
    await call("ledgera_ackIntent", proof);
    await call("ledgera_ackIntent", proof);
    return intentHash;
  }
  const first = await register({
    ...intent,
    requestId: requestId(),
    payloadHash: zeroHash,
  });
  const intentHash = await register(intent);
  const { gas } = await validateCalls(deployment, {
    intent,
    input,
  });
  const rawTx = await gateway.signTransaction({
    to: ledgerForwarder,
    data: input,
    chainId: deployment.chainId,
    type: "eip1559",
    gas: BigInt(gas),
    nonce: 0,
    maxFeePerGas:
      deployment.environment === "op"
        ? feeCap(BigInt(await call<Hex>("eth_gasPrice")))
        : 1n,
    maxPriorityFeePerGas: 1n,
  });
  await assert.rejects(
    call("eth_sendRawTransaction", rawTx),
    /INTENT_REQUIRED/,
  );
  const forwarded = { txHash: keccak256(rawTx) };
  const submit = {
    intentHash,
    rawTx,
    signature: await sign(
      gateway,
      digest(deployment, "GatewaySubmission", { intentHash, ...forwarded }),
    ),
  };
  await assert.rejects(
    call("ledgera_submitIntent", { ...submit, firstNonce: "1" }),
    /INVALID_INTENT/,
  );
  const accepted = await call<IntentState>("ledgera_submitIntent", submit);
  assert.equal(accepted.result?.kind, "accepted");
  assert.equal(instance.node.book?.states.get(first)?.result, undefined);
  assert.deepEqual(await call("ledgera_submitIntent", submit), accepted);
  const rpc = createPublicClient({ transport: http(url), cacheTime: 0 });
  assert.equal(
    (
      await rpc.waitForTransactionReceipt({
        hash: forwarded.txHash,
        pollingInterval: 100,
        timeout: 5000,
      })
    ).status,
    "success",
  );
  assert.equal(
    await rpc.readContract({
      address: kycRegistry,
      abi: kycRegistryAbi,
      functionName: "vaspOf",
      args: [treasury],
    }),
    1,
  );
  assert.equal(await rpc.getBalance({ address: admin.address }), 0n);
  assert.equal(
    instance.node.book?.records.filter((r) => r.event.kind === "denied").length,
    0,
  );
  console.log(
    "Independent relay requests, payload validation and admin forwarding passed",
  );
  return forwarded.txHash;
}
