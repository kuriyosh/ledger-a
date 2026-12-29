import { createHash, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readDeployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { ledgerAddress } from "@ledgera/shared/forward-request";
import { rawSequencer } from "@ledgera/shared/sequencer";
import { serviceApp, startService } from "@ledgera/shared/server";
import { getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { demoEnv } from "./env.ts";
import { mintChain, mintInput, mintService } from "./mint.ts";
import {
  depositCustomerInput,
  issueInput,
  treasuryService,
  treasuryToken,
  vaspParam,
} from "./treasury.ts";

const env = demoEnv.parse(process.env);
const deployment = await readDeployment(env.DEPLOYMENTS_FILE);
const issuer = privateKeyToAccount(env.ISSUER_PRIVATE_KEY);
const chain = mintChain(deployment, env.SEQUENCER_URL, issuer);
await chain.verify();

const migrations = fileURLToPath(new URL("./db/migrations/", import.meta.url));
const database = await openDatabase(env.DATABASE_URL, "demo", migrations);
const transactions = mintService(
  database,
  chain,
  rawSequencer(env.SEQUENCER_URL),
);
const treasury = treasuryService(
  database,
  deployment,
  chain,
  transactions,
  issuer.address,
  {
    a: {
      address: ledgerAddress(
        deployment.relay,
        getAddress(env.VASP_A_TREASURY_ADDRESS),
        2,
      ),
      url: env.VASP_A_URL,
      key: env.VASP_A_DEMO_KEY,
    },
    b: {
      address: ledgerAddress(
        deployment.relay,
        getAddress(env.VASP_B_TREASURY_ADDRESS),
        2,
      ),
      url: env.VASP_B_URL,
      key: env.VASP_B_DEMO_KEY,
    },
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
  const token = treasuryToken.safeParse(context.req.query("token"));
  if (!token.success)
    throw new ServiceError("INVALID_REQUEST", "通貨が不明です。", 400);
  return context.json(await treasury.issuerOverview(token.data));
});
app.post("/v1/issuer/mint", async (context) => {
  authorize(context.req.header("Authorization"));
  const input = mintInput
    .extend({ requestId: z.uuidv7() })
    .safeParse(await context.req.json().catch(() => null));
  if (!input.success)
    throw new ServiceError("INVALID_REQUEST", "Invalid mint request", 400);
  return context.json(
    await treasury.mint(`api:${input.data.requestId}`, input.data),
    201,
  );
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
  const input = issueInput
    .extend({ requestId: z.uuidv7() })
    .safeParse(await context.req.json().catch(() => null));
  if (!vasp.success || !input.success)
    throw new ServiceError(
      "INVALID_REQUEST",
      "発行先の VASP、通貨、金額を指定してください。",
      400,
    );
  return context.json(
    await treasury.issue(input.data.requestId, vasp.data, input.data),
    201,
  );
});
app.post("/v1/treasury/:vasp/deposit", async (context) => {
  authorize(context.req.header("Authorization"));
  const vasp = vaspParam.safeParse(context.req.param("vasp"));
  const input = depositCustomerInput
    .extend({ requestId: z.uuidv7() })
    .safeParse(await context.req.json().catch(() => null));
  if (!vasp.success || !input.success)
    throw new ServiceError(
      "INVALID_REQUEST",
      "入金先、通貨、金額を指定してください。",
      400,
    );
  return context.json(
    await treasury.deposit(input.data.requestId, vasp.data, input.data),
    201,
  );
});
const stop = new AbortController();
const worker = transactions.poll(stop.signal);
startService(app, env, {
  onShutdown: () => stop.abort(),
  onClose: async () => {
    await worker;
    await database.close();
  },
});
