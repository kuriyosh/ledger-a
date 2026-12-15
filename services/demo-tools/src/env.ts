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
  VASP_A_ADMIN_PRIVATE_KEY: privateKey,
  VASP_B_ADMIN_PRIVATE_KEY: privateKey,
  VASP_A_TREASURY_PRIVATE_KEY: privateKey,
  VASP_B_TREASURY_PRIVATE_KEY: privateKey,
  DEMO_ADMIN_TOKEN: bearer,
});
