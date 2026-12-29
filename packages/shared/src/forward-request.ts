import {
  type Address,
  concatHex,
  getContractAddress,
  type Hex,
  hashTypedData,
  keccak256,
  type LocalAccount,
  padHex,
} from "viem";

export type ForwardSigner = Pick<LocalAccount, "address" | "signTypedData">;
export type AccountFactory = {
  registry: Address;
  customerImplementation: Address;
};

export function customerAddress(factory: AccountFactory, signer: Address) {
  // Must match the ERC-1167 creation code used by Clones.cloneDeterministic in the registry proxy.
  return getContractAddress({
    opcode: "CREATE2",
    from: factory.registry,
    salt: padHex(signer, { size: 32 }),
    bytecode: concatHex([
      "0x3d602d80600a3d3981f3363d3d373d3d3d363d73",
      factory.customerImplementation,
      "0x5af43d82803e903d91602b57fd5bf3",
    ]),
  });
}

export const forwardRequestTypes = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "prevChainHash", type: "bytes32" },
    { name: "requestId", type: "bytes16" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
} as const;

export type ForwardRequest = {
  from: Address;
  to: Address;
  value: bigint;
  gas: bigint;
  prevChainHash: Hex;
  requestId: Hex;
  deadline: number;
  data: Hex;
};

type ForwarderDomain = { chainId: number; verifyingContract: Address };

export function forwardId(uuid: string): Hex {
  return `0x${uuid.replaceAll("-", "")}`;
}

function domain(options: ForwarderDomain) {
  return { ...options, name: "ledgerA Forwarder", version: "2" };
}

function forwardRequestData(options: ForwarderDomain, message: ForwardRequest) {
  return {
    domain: domain(options),
    types: forwardRequestTypes,
    primaryType: "ForwardRequest",
    message,
  } as const;
}

export function hashForwardRequest(
  options: ForwarderDomain,
  message: ForwardRequest,
) {
  return hashTypedData(forwardRequestData(options, message));
}

export function signForwardRequest(
  signer: ForwardSigner,
  options: ForwarderDomain,
  message: ForwardRequest,
) {
  return signer.signTypedData(forwardRequestData(options, message));
}

function batchData(
  options: ForwarderDomain,
  calls: readonly ForwardRequest[],
  from: Address,
) {
  const requestsHash = keccak256(
    concatHex(calls.map((call) => hashForwardRequest(options, call))),
  );
  return {
    domain: domain(options),
    types: {
      ForwardBatch: [
        { name: "from", type: "address" },
        { name: "requestsHash", type: "bytes32" },
      ],
    },
    primaryType: "ForwardBatch",
    message: { from, requestsHash },
  } as const;
}

export function hashForwardBatch(
  options: ForwarderDomain,
  calls: readonly ForwardRequest[],
  from: Address,
) {
  return hashTypedData(batchData(options, calls, from));
}

export function signForwardBatch(
  signer: LocalAccount,
  options: ForwarderDomain,
  calls: readonly ForwardRequest[],
) {
  return signer.signTypedData(batchData(options, calls, signer.address));
}
