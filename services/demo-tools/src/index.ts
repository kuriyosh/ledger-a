import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readDeployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { rawGateway } from "@ledgera/shared/raw-gateway";
import { serviceApp, startService } from "@ledgera/shared/server";
import { privateKeyToAccount } from "viem/accounts";
import {
  depositHash,
  depositInput,
  enforcementDemo,
  enforcementInput,
  externalTestTransaction,
} from "./enforcement-demo.ts";
import { demoEnv } from "./env.ts";
import { mintChain, mintInput, mintService } from "./mint.ts";
import { runService } from "./runs.ts";
import {
  depositCustomerInput,
  issueInput,
  treasuryService,
  vaspParam,
} from "./treasury.ts";

const env = demoEnv.parse(process.env);
const deployment = await readDeployment(env.DEPLOYMENTS_FILE);
const issuer = privateKeyToAccount(env.ISSUER_PRIVATE_KEY);
const chain = mintChain(deployment, env.L2_RPC_URL, issuer);
await chain.verify();

const migrations = fileURLToPath(new URL("./db/migrations/", import.meta.url));
const database = await openDatabase(env.DATABASE_URL, "demo", migrations);
const treasury = treasuryService(
  database,
  deployment,
  chain,
  mintService(database, chain, rawGateway(env.GATEWAY_URL)),
  issuer.address,
  {
    a: privateKeyToAccount(env.VASP_A_TREASURY_PRIVATE_KEY),
    b: privateKeyToAccount(env.VASP_B_TREASURY_PRIVATE_KEY),
  },
  {
    a: privateKeyToAccount(env.VASP_A_ADMIN_PRIVATE_KEY),
    b: env.VASP_B_ADMIN_PRIVATE_KEY
      ? privateKeyToAccount(env.VASP_B_ADMIN_PRIVATE_KEY)
      : undefined,
  },
);
const runs = runService(
  database,
  env.GATEWAY_URL,
  {
    A: { url: env.VASP_A_URL, adminToken: env.VASP_A_ADMIN_TOKEN },
    B: { url: env.VASP_B_URL, adminToken: env.VASP_B_ADMIN_TOKEN },
  },
  chain.latest,
  treasury.seed,
);

const hash = (value: string) => createHash("sha256").update(value).digest();
const tokenHash = hash(`Bearer ${env.GATEWAY_ADMIN_TOKEN}`);
function authorize(header?: string) {
  if (!timingSafeEqual(hash(header ?? ""), tokenHash))
    throw new ServiceError(
      "UNAUTHORIZED",
      "Demo administrator token required",
      401,
    );
}

const app = serviceApp("demo-tools");
const externalAccount = env.ATTACKER_PRIVATE_KEY
  ? privateKeyToAccount(env.ATTACKER_PRIVATE_KEY)
  : undefined;
app.post("/v1/attacker/test-transaction", async (context) => {
  authorize(context.req.header("Authorization"));
  if (!externalAccount)
    throw new ServiceError(
      "EXTERNAL_TEST_UNAVAILABLE",
      "外部ユーザーのデモ用アドレスが設定されていません。",
      409,
    );
  return context.json(
    await externalTestTransaction(
      chain.client,
      deployment,
      env.GATEWAY_URL,
      externalAccount,
    ),
  );
});
if (
  deployment.environment === "devnet" &&
  env.L1_RPC_URL &&
  env.L2_DIRECT_RPC_URL &&
  env.ATTACKER_PRIVATE_KEY
) {
  const enforcement = enforcementDemo(
    database,
    deployment,
    {
      l1: env.L1_RPC_URL,
      l2: env.L2_RPC_URL,
      direct: env.L2_DIRECT_RPC_URL,
      gateway: env.GATEWAY_URL,
    },
    env.ATTACKER_PRIVATE_KEY,
    env.ATTACKER_MAX_FEE_PER_GAS_WEI,
  );
  app.get("/v1/attacker/status", async (context) => {
    authorize(context.req.header("Authorization"));
    return context.json(await enforcement.status());
  });
  app.post("/v1/attacker/l1-deposit", async (context) => {
    authorize(context.req.header("Authorization"));
    const input = depositInput.safeParse(
      await context.req.json().catch(() => undefined),
    );
    const id = context.req.header("Idempotency-Key") ?? randomUUID();
    if (!input.success || !/^[A-Za-z0-9._-]{1,80}$/.test(id))
      throw new ServiceError(
        "INVALID_REQUEST",
        "Invalid demo deposit request",
        400,
      );
    return context.json(await enforcement.startDeposit(input.data, id), 201);
  });
  app.get("/v1/attacker/deposits/latest", async (context) => {
    authorize(context.req.header("Authorization"));
    return context.json(await enforcement.latestDeposit());
  });
  app.get("/v1/attacker/deposits/:hash", async (context) => {
    authorize(context.req.header("Authorization"));
    const hash = depositHash.safeParse(context.req.param("hash"));
    if (!hash.success)
      throw new ServiceError(
        "INVALID_REQUEST",
        "Invalid demo deposit hash",
        400,
      );
    return context.json(await enforcement.readDeposit(hash.data));
  });
  app.post("/v1/attacker/l2-send", async (context) => {
    authorize(context.req.header("Authorization"));
    const input = enforcementInput.safeParse(
      await context.req.json().catch(() => undefined),
    );
    if (!input.success)
      throw new ServiceError(
        "INVALID_REQUEST",
        "Invalid demo transaction",
        400,
      );
    return context.json(await enforcement.send(input.data));
  });
}

async function gatewayControl(
  path: "state" | "reorder-next",
  method: "GET" | "POST",
) {
  try {
    const response = await fetch(
      new URL(`/admin/demo/${path}`, env.GATEWAY_URL),
      {
        method,
        headers: {
          Authorization: `Bearer ${env.GATEWAY_ADMIN_TOKEN}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      },
    );
    const data = await response.json();
    return Response.json(data, { status: response.status });
  } catch {
    throw new ServiceError(
      "GATEWAY_UNAVAILABLE",
      "The demo Gateway is unavailable",
      503,
    );
  }
}
app.get("/v1/demo/state", (context) => {
  authorize(context.req.header("Authorization"));
  return gatewayControl("state", "GET");
});
app.post("/v1/demo/reorder-next", (context) => {
  authorize(context.req.header("Authorization"));
  return gatewayControl("reorder-next", "POST");
});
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
app.post("/v1/demo/runs", async (context) => {
  authorize(context.req.header("Authorization"));
  return context.json(await runs.start(), 201);
});
app.get("/v1/demo/runs/current", async (context) =>
  context.json(await runs.current()),
);
startService(app, env, { onClose: database.close });
