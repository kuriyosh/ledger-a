import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readDeployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { rawSequencer } from "@ledgera/shared/sequencer";
import { serviceApp, startService } from "@ledgera/shared/server";
import { privateKeyToAccount } from "viem/accounts";
import { demoEnv } from "./env.ts";
import { mintChain, mintInput, mintService } from "./mint.ts";
import {
  depositCustomerInput,
  issueInput,
  treasuryService,
  vaspParam,
} from "./treasury.ts";

const env = demoEnv.parse(process.env);
const deployment = await readDeployment(env.DEPLOYMENTS_FILE);
const issuer = privateKeyToAccount(env.ISSUER_PRIVATE_KEY);
const chain = mintChain(deployment, env.SEQUENCER_URL, issuer);
await chain.verify();

const migrations = fileURLToPath(new URL("./db/migrations/", import.meta.url));
const database = await openDatabase(env.DATABASE_URL, "demo", migrations);
const treasury = treasuryService(
  database,
  deployment,
  chain,
  mintService(database, chain, rawSequencer(env.SEQUENCER_URL)),
  issuer.address,
  {
    a: privateKeyToAccount(env.VASP_A_TREASURY_PRIVATE_KEY),
    b: privateKeyToAccount(env.VASP_B_TREASURY_PRIVATE_KEY),
  },
  {
    a: privateKeyToAccount(env.VASP_A_ADMIN_PRIVATE_KEY),
    b: privateKeyToAccount(env.VASP_B_ADMIN_PRIVATE_KEY),
  },
);
const hash = (value: string) => createHash("sha256").update(value).digest();
const tokenHash = hash(`Bearer ${env.DEMO_ADMIN_TOKEN}`);
function authorize(header?: string) {
  if (!timingSafeEqual(hash(header ?? ""), tokenHash))
    throw new ServiceError(
      "UNAUTHORIZED",
      "Demo administrator token required",
      401,
    );
}

const app = serviceApp("demo-tools");
app.get("/v1/issuer/overview", async (context) => {
  authorize(context.req.header("Authorization"));
  return context.json(await treasury.issuerOverview());
});
app.post("/v1/issuer/mint", async (context) => {
  authorize(context.req.header("Authorization"));
  const input = mintInput.safeParse(
    await context.req.json().catch(() => undefined),
  );
  const key = context.req.header("Idempotency-Key") ?? randomUUID();
  if (!input.success || !/^[A-Za-z0-9._-]{1,80}$/.test(key))
    throw new ServiceError("INVALID_REQUEST", "Invalid mint request", 400);
  return context.json(await treasury.mint(`api:${key}`, input.data), 201);
});
app.get("/v1/treasury/:vasp", async (context) => {
  authorize(context.req.header("Authorization"));
  const vasp = vaspParam.safeParse(context.req.param("vasp"));
  if (!vasp.success)
    throw new ServiceError("INVALID_REQUEST", "VASP が不明です。", 400);
  return context.json(await treasury.status(vasp.data));
});
app.post("/v1/treasury/:vasp/issue", async (context) => {
  authorize(context.req.header("Authorization"));
  const vasp = vaspParam.safeParse(context.req.param("vasp"));
  const input = issueInput.safeParse(
    await context.req.json().catch(() => undefined),
  );
  const key = context.req.header("Idempotency-Key") ?? randomUUID();
  if (!vasp.success || !input.success || !/^[A-Za-z0-9._-]{1,80}$/.test(key))
    throw new ServiceError(
      "INVALID_REQUEST",
      "発行する VASP と金額を指定してください。",
      400,
    );
  return context.json(
    await treasury.issue(key, vasp.data, input.data.amount),
    201,
  );
});
app.post("/v1/treasury/:vasp/deposit", async (context) => {
  authorize(context.req.header("Authorization"));
  const vasp = vaspParam.safeParse(context.req.param("vasp"));
  const input = depositCustomerInput.safeParse(
    await context.req.json().catch(() => undefined),
  );
  const key = context.req.header("Idempotency-Key") ?? randomUUID();
  if (!vasp.success || !input.success || !/^[A-Za-z0-9._-]{1,80}$/.test(key))
    throw new ServiceError(
      "INVALID_REQUEST",
      "入金先と金額を指定してください。",
      400,
    );
  return context.json(
    await treasury.deposit(key, vasp.data, input.data.to, input.data.amount),
    201,
  );
});
startService(app, env, { onClose: database.close });
