import { databaseUrl } from "@ledgera/shared/db";
import { serverEnv } from "@ledgera/shared/server";
import { z } from "zod";

const url = z.url({ protocol: /^https?$/ });
const privateKey = z.templateLiteral([
  "0x",
  z.string().regex(/^[a-fA-F0-9]{64}$/),
]);
const bearer = z.string().regex(/^\S+$/);
export const demoEnv = serverEnv.extend({
  PORT: serverEnv.shape.PORT.default(8660),
  DEMO_MODE: z.stringbool().pipe(z.literal(true)),
  DATABASE_URL: databaseUrl,
  DEPLOYMENTS_FILE: z.string().min(1),
  SEQUENCER_URL: url,
  ISSUER_PRIVATE_KEY: privateKey,
  VASP_A_URL: url,
  VASP_B_URL: url,
  VASP_A_DEMO_KEY: bearer,
  VASP_B_DEMO_KEY: bearer,
  VASP_A_TREASURY_ADDRESS: z.string(),
  VASP_B_TREASURY_ADDRESS: z.string(),
  DEMO_ADMIN_TOKEN: bearer,
});
