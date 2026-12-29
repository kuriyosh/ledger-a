import { fileURLToPath } from "node:url";
import { readDeployment } from "@ledgera/config";
import { openDatabase } from "@ledgera/shared/db";
import { ledgerSigner } from "@ledgera/shared/forward-request";
import { startService } from "@ledgera/shared/server";
import { privateKeyToAccount } from "viem/accounts";
import { alertService } from "./alerts.ts";
import { registryChain } from "./chain.ts";
import { customerService } from "./customers.ts";
import { AlertStore } from "./db/alerts.ts";
import { VaspStore } from "./db/store.ts";
import { SwapStore } from "./db/swaps.ts";
import { TransferStore } from "./db/transfers.ts";
import { TravelRuleStore } from "./db/travel-rules.ts";
import { disclosureRoutes, disclosureStore } from "./disclosures.ts";
import { vaspEnv } from "./env.ts";
import { vaspApp } from "./http.ts";
import { intentStore } from "./intents.ts";
import { quoteService } from "./quotes.ts";
import { sequencerRelay } from "./sequencer-relay.ts";
import { swapChain } from "./swap-chain.ts";
import { swapService } from "./swaps.ts";
import { transferService } from "./transfers.ts";
import { travelRuleService } from "./travel-rules.ts";
import { treasuryRoutes } from "./treasury.ts";
import { createWalletVault } from "./wallet-vault.ts";

const env = vaspEnv.parse(process.env);
const deployments = await readDeployment(env.DEPLOYMENTS_FILE);
const admin = privateKeyToAccount(env.VASP_ADMIN_PRIVATE_KEY);
const signer = privateKeyToAccount(env.VASP_SIGNER_PRIVATE_KEY);
const migrations = fileURLToPath(new URL("./db/migrations/", import.meta.url));
const database = await openDatabase(env.DATABASE_URL, env.schema, migrations);
const intents = intentStore(
  database.db,
  deployments,
  env.VASP_ID,
  privateKeyToAccount(env.ORDER_PRIVATE_KEY),
  env.GATEWAY_URL,
  env.GATEWAY_KEY,
  env.SEQUENCER_URL,
);
const chain = registryChain(deployments, env.SEQUENCER_URL, admin, env.VASP_ID);
if ((await chain.client.getChainId()) !== deployments.chainId) {
  throw new Error("VASP RPC chain ID does not match the deployment");
}
const vasp = await chain.vasp(env.VASP_ID);
if (
  vasp.admin.toLowerCase() !== admin.address.toLowerCase() ||
  vasp.travelRuleSigner.toLowerCase() !== signer.address.toLowerCase()
) {
  throw new Error("VASP keys do not match KycRegistry");
}

const vault = createWalletVault(env.VASP_KEY_ENCRYPTION_KEY, deployments.relay);
const store = new VaspStore(database.db, env.CUSTOMER_ID_PREFIX, vault);
await store.verifyWalletKey();
const customers = customerService(store, chain, intents, env.KYC_VALIDITY_DAYS);
const transferReader = chain.reader;
const travelRule = travelRuleService(
  new TravelRuleStore(database.db),
  store,
  chain,
  transferReader,
  deployments,
  env.VASP_ID,
  signer,
  env.TRAVEL_RULE_AUTO_APPROVE,
  env.TRAVEL_RULE_TTL_SEC,
);
const transferStore = new TransferStore(database.db, vault);
const swapStore = new SwapStore(database.db);
const sequencer = sequencerRelay(
  env.SEQUENCER_URL,
  deployments.contracts.ledgerForwarder,
  intents,
);
const maker = env.TREASURY_PRIVATE_KEY
  ? ledgerSigner(
      deployments.relay,
      privateKeyToAccount(env.TREASURY_PRIVATE_KEY),
      2,
    )
  : undefined;

const quotes = quoteService(
  swapStore,
  chain,
  deployments,
  env.VASP_ID,
  maker,
  intents,
  database.db,
  env.RFQ_RATE_JPY_PER_USD,
);
const swaps = swapService(
  swapStore,
  transferStore,
  swapChain(chain.client, deployments, transferReader),
  sequencer,
  travelRule,
  env.VASP_ID,
);
const transfers = transferService(
  transferStore,
  transferReader,
  sequencer,
  travelRule,
  database.exclusive,
  swaps,
);
const alerts = alertService(
  new AlertStore(database.db),
  chain,
  {
    USDLA: deployments.contracts.USDLA,
    JPYLA: deployments.contracts.JPYLA,
    mockUsdc: deployments.contracts.mockUsdc,
  },
  {
    ownId: env.VASP_ID,
    signer,
    url: env.CONSORTIUM_URL,
    rules: {
      thresholds: {
        USDLA: env.AML_THRESHOLD_USDLA,
        JPYLA: env.AML_THRESHOLD_JPYLA,
        mockUsdc: env.AML_THRESHOLD_USDLA,
      },
      watchlist: env.AML_WATCHLIST,
    },
  },
  database.exclusive,
);
const shutdown = new AbortController();
const polling = Promise.all([
  intents.poll(shutdown.signal),
  customers.poll(shutdown.signal),
  transfers.poll(shutdown.signal),
  alerts.poll(shutdown.signal),
]);
const app = vaspApp(
  store,
  customers,
  chain,
  env.ADMIN_TOKEN,
  transfers,
  travelRule,
  quotes,
  alerts,
  intents,
  env.VASP_ID,
);
intents.routes(app, env.INTENT_AUDIT_KEY);
if (env.DEMO_KEY && maker)
  treasuryRoutes(
    app,
    database.db,
    env.DEMO_KEY,
    maker,
    chain,
    deployments,
    env.VASP_ID,
    intents,
  );
disclosureRoutes(app, disclosureStore(database.db), env.AUDITOR_API_KEY);
startService(app, env, {
  onShutdown: () => shutdown.abort(),
  onClose: async () => {
    await polling;
    await database.close();
  },
});
