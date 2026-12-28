import { blocklistAbi, kycRegistryAbi } from "@ledgera/abis";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddress,
} from "viem";
import { z } from "zod";

const address = z
  .string()
  .refine((value) => isAddress(value, { strict: false }))
  .transform((value) => getAddress(value.toLowerCase()));
const bytes = z
  .string()
  .regex(/^0x(?:[a-fA-F0-9]{2})*$/)
  .transform((value) => value.toLowerCase() as Hex);
const bytes32 = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/)
  .transform((value) => value.toLowerCase() as Hex);
export const vaspId = z.int().min(1).max(0x7fff_ffff);
export const memberId = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const memberInput = z.object({ memberId });
const common = {
  reason: z.string().trim().min(1).max(500),
  requestedBy: z
    .union([z.object({ vaspId }), z.object({ memberId })])
    .optional(),
};
export const proposalInput = z.discriminatedUnion("type", [
  z.object({
    ...common,
    type: z.literal("BLOCK_ACCOUNT"),
    params: z.object({ account: address, reasonId: bytes32 }),
  }),
  z.object({
    ...common,
    type: z.literal("UNBLOCK_ACCOUNT"),
    params: z.object({ account: address }),
  }),
  z.object({
    ...common,
    type: z.literal("REGISTER_VASP"),
    params: z.object({
      vaspId,
      admin: address,
      travelRuleSigner: address,
      permissions: z.int().min(0).max(3).default(1),
      name: z.string().trim().min(1).max(120),
      endpoint: z.url({ protocol: /^https?$/ }),
    }),
  }),
  z.object({
    ...common,
    type: z.literal("SET_VASP_PERMISSIONS"),
    params: z.object({ vaspId, permissions: z.int().min(0).max(3) }),
  }),
  z.object({
    ...common,
    type: z.literal("SET_VASP_STATUS"),
    params: z.object({
      vaspId,
      status: z
        .union([z.literal(1), z.literal(2), z.enum(["ACTIVE", "SUSPENDED"])])
        .transform((value) =>
          value === "ACTIVE" ? 1 : value === "SUSPENDED" ? 2 : value,
        ),
    }),
  }),
  z.object({
    ...common,
    type: z.literal("REGISTER_OPERATOR_ACCOUNT"),
    params: z.object({
      account: address,
      vaspId: z.int().min(0).max(0x7fff_ffff),
      kind: z
        .union([z.literal(3), z.literal(4), z.enum(["RELAYER", "OPERATOR"])])
        .transform((value) =>
          value === "RELAYER" ? 3 : value === "OPERATOR" ? 4 : value,
        ),
    }),
  }),
  z.object({
    ...common,
    type: z.literal("RAW"),
    params: z.object({ to: address, data: bytes }),
  }),
]);
export type ProposalInput = z.infer<typeof proposalInput>;

export type ProposalTargets = { kycRegistry: Address; blocklist: Address };

export function proposalCall(targets: ProposalTargets, input: ProposalInput) {
  const abi = kycRegistryAbi;
  if (input.type === "RAW") return input.params;
  let data: Hex;
  switch (input.type) {
    case "BLOCK_ACCOUNT":
      return {
        to: targets.blocklist,
        data: encodeFunctionData({
          abi: blocklistAbi,
          functionName: "blockAccount",
          args: [input.params.account, input.params.reasonId],
        }),
      };
    case "UNBLOCK_ACCOUNT":
      return {
        to: targets.blocklist,
        data: encodeFunctionData({
          abi: blocklistAbi,
          functionName: "unblockAccount",
          args: [input.params.account],
        }),
      };
    case "REGISTER_VASP": {
      const { vaspId, admin, travelRuleSigner, name, endpoint } = input.params;
      data = encodeFunctionData({
        abi,
        functionName: "registerVasp",
        args: [
          vaspId,
          admin,
          travelRuleSigner,
          name,
          endpoint,
          input.params.permissions,
        ],
      });
      break;
    }
    case "SET_VASP_PERMISSIONS":
      data = encodeFunctionData({
        abi,
        functionName: "setVaspPermissions",
        args: [input.params.vaspId, input.params.permissions],
      });
      break;
    case "SET_VASP_STATUS":
      data = encodeFunctionData({
        abi,
        functionName: "setVaspStatus",
        args: [input.params.vaspId, input.params.status],
      });
      break;
    case "REGISTER_OPERATOR_ACCOUNT":
      data = encodeFunctionData({
        abi,
        functionName: "registerOperatorAccount",
        args: [input.params.account, input.params.vaspId, input.params.kind],
      });
      break;
  }
  return { to: targets.kycRegistry, data };
}
