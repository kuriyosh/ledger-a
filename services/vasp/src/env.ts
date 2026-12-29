import { databaseUrl } from "@ledgera/shared/db";
import { serverEnv } from "@ledgera/shared/server";
import { z } from "zod";

const httpUrl = z.url({ protocol: /^https?$/ });
const token = z.string().regex(/^\S+$/);
const privateKey = z.templateLiteral([
  "0x",
  z.string().regex(/^[a-fA-F0-9]{64}$/),
]);

import { amlThreshold, amlWatchlist } from "./aml-rules.ts";
import { rateInput } from "./quote-model.ts";
import { maximumTravelRuleTtlSeconds } from "./travel-rule-model.ts";

export const vaspEnv = serverEnv
  .extend({
    PORT: serverEnv.shape.PORT.optional(),
    DATABASE_URL: databaseUrl,
    DEPLOYMENTS_FILE: z.string().min(1),
    SEQUENCER_URL: httpUrl,
    CONSORTIUM_URL: httpUrl.optional(),
    GATEWAY_URL: httpUrl,
    GATEWAY_KEY: token,
    ORDER_PRIVATE_KEY: privateKey,
    INTENT_AUDIT_KEY: token,
    DEMO_KEY: token.optional(),
    VASP_ID: z.coerce.number().pipe(z.union([z.literal(1), z.literal(2)])),
    VASP_NAME: z.string().min(1),
    CUSTOMER_ID_PREFIX: z.enum(["A", "B"]),
    VASP_ADMIN_PRIVATE_KEY: privateKey,
    VASP_SIGNER_PRIVATE_KEY: privateKey,
    VASP_KEY_ENCRYPTION_KEY: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .transform((value) => Buffer.from(value, "hex")),
    ADMIN_TOKEN: token,
    AUDITOR_API_KEY: token,
    KYC_VALIDITY_DAYS: z.coerce
      .number()
      .int()
      .positive()
      .max(36_500)
      .default(365),
    TRAVEL_RULE_AUTO_APPROVE: z.stringbool().default(false),
    TRAVEL_RULE_TTL_SEC: z.coerce
      .number()
      .int()
      .positive()
      .max(maximumTravelRuleTtlSeconds)
      .default(600),
    AML_THRESHOLD_USDLA: amlThreshold.prefault("5000"),
    AML_THRESHOLD_JPYLA: amlThreshold.prefault("500000"),
    AML_WATCHLIST: amlWatchlist,
    TREASURY_PRIVATE_KEY: privateKey.optional(),
    RFQ_RATE_JPY_PER_USD: rateInput.default("155.20"),
  })
  .refine((env) => env.CUSTOMER_ID_PREFIX === (env.VASP_ID === 1 ? "A" : "B"), {
    path: ["CUSTOMER_ID_PREFIX"],
    message: "Customer ID prefix must match VASP_ID",
  })
  .transform((env) => ({
    ...env,
    PORT: env.PORT ?? 8620 + env.VASP_ID,
    schema: env.VASP_ID === 1 ? "vasp_a" : "vasp_b",
  }));
