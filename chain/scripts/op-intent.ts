import type { Address } from "viem";

export function chainIntent(
  admin: Address,
  roles: {
    unsafeBlockSigner: Address;
    batcher: Address;
    proposer: Address;
    challenger: Address;
  },
) {
  return {
    baseFeeVaultRecipient: admin,
    l1FeeVaultRecipient: admin,
    sequencerFeeVaultRecipient: admin,
    operatorFeeVaultRecipient: admin,
    roles: {
      l1ProxyAdminOwner: admin,
      l2ProxyAdminOwner: admin,
      systemConfigOwner: admin,
      ...roles,
    },
    deployOverrides: {
      l2BlockTime: 2,
      gasPriceOracleBaseFeeScalar: 0,
      gasPriceOracleBlobBaseFeeScalar: 0,
    },
  };
}
