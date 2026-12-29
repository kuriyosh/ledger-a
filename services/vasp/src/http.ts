import { createHash, timingSafeEqual } from "node:crypto";
import { ServiceError } from "@ledgera/shared/errors";
import { verifyHttpRequest } from "@ledgera/shared/http-signature";
import { serviceApp } from "@ledgera/shared/server";
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import type { alertService } from "./alerts.ts";
import type { registryChain } from "./chain.ts";
import type { customerService } from "./customers.ts";
import type { VaspStore } from "./db/store.ts";
import { quoteInput, swapSettingsInput } from "./quote-model.ts";
import type { quoteService } from "./quotes.ts";
import type { transferService } from "./transfers.ts";
import {
  confirmInput,
  refIdInput,
  travelMessage,
} from "./travel-rule-model.ts";
import type { travelRuleService } from "./travel-rules.ts";

const email = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const name = z.string().trim().min(1).max(200);
const customerInput = z.object({
  familyName: name,
  givenName: name,
  dateOfBirth: z.iso.date(),
  country: z.string().regex(/^[A-Z]{2}$/),
  addressLine: z.string().trim().min(1).max(500),
  email,
});
const customerId = z.string().regex(/^[AB]-\d{6,19}$/);
const requestId = z.uuidv7().lowercase();
const transferInput = z.strictObject({
  requestId,
  toAddress: z
    .string()
    .refine((value) => isAddress(value, { strict: false }))
    .transform((value) => getAddress(value.toLowerCase())),
  token: z.enum(["JPYLA", "USDLA"]),
  amount: z
    .string()
    .regex(/^\d{1,78}$/)
    .transform(BigInt)
    .refine((amount) => amount > 0n && amount < 1n << 256n),
  beneficiaryName: z
    .object({ primaryIdentifier: name, secondaryIdentifier: name })
    .optional(),
});
const transferId = z.string().regex(/^tr_[a-zA-Z0-9-]{1,64}$/);
const historyLimit = z.coerce.number().int().positive().max(1000).default(100);
const sessionInput = z.object({ email });
const authHash = (value: string) => createHash("sha256").update(value).digest();

const swapId = z.string().regex(/^q_[0-9a-f]{32}$/);
const swapInput = z.strictObject({
  quoteId: swapId,
  requestId,
});
function signedJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ServiceError("INVALID_REQUEST", "Invalid JSON body", 400);
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ServiceError("INVALID_REQUEST", "Invalid request", 400);
  return result.data;
}

const registryActions = ["register", "suspend", "reinstate"] as const;

export function vaspApp(
  store: VaspStore,
  service: ReturnType<typeof customerService>,
  chain: Pick<ReturnType<typeof registryChain>, "balances" | "reader">,
  adminToken: string,
  transfers: ReturnType<typeof transferService>,
  travelRule: ReturnType<typeof travelRuleService>,
  swaps: ReturnType<typeof quoteService>,
  alerts: ReturnType<typeof alertService>,
  intents: import("./intents.ts").IntentStore,
  ownId: number,
) {
  const app = serviceApp("vasp");
  const knownAdmin = authHash(`Bearer ${adminToken}`);

  app.use("/v1/admin/*", async (context, next) => {
    const auth = authHash(context.req.header("Authorization") ?? "");
    if (!timingSafeEqual(knownAdmin, auth)) {
      throw new ServiceError("UNAUTHORIZED", "VASP admin token required", 401);
    }
    await next();
  });

  for (const path of [
    "/v1/customers",
    "/v1/me/*",
    "/v1/admin/customers/*",
    "/v1/admin/travel-rule/*",
    "/vasp/v1/travel-rule/*",
  ]) {
    app.use(path, async (context, next) => {
      if (
        (context.req.method === "POST" || path.startsWith("/vasp/")) &&
        !(await travelRule.resolveVasp(ownId)).active
      ) {
        throw new ServiceError(
          "CUSTOMER_MANAGEMENT_REQUIRED",
          "顧客管理権限がありません。",
          403,
        );
      }
      await next();
    });
  }

  async function session(authorization: string | undefined) {
    const match = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? "");
    const id = match && (await store.sessionCustomer(match[1]));
    if (!id)
      throw new ServiceError("UNAUTHORIZED", "Customer session required", 401);
    return store.customer(id);
  }

  app.post("/v1/customers", async (context) => {
    const customer = parse(
      customerInput,
      await context.req.json().catch(() => undefined),
    );
    return context.json(await store.createCustomer(customer), 201);
  });
  app.post("/v1/session", async (context) => {
    const { email } = parse(
      sessionInput,
      await context.req.json().catch(() => undefined),
    );
    return context.json(await store.startSession(email));
  });
  app.get("/v1/me", async (context) =>
    context.json(await session(context.req.header("Authorization"))),
  );
  app.get("/v1/me/balances", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    if (!customer.address)
      return context.json({ JPYLA: "0", USDLA: "0", mockUsdc: "0" });
    if (context.req.query("details") === "1")
      return context.json(
        await store.walletSummary(customer.id, customer.address, chain),
      );
    return context.json(await chain.balances(customer.address));
  });
  /** 送金指示のエントリポイント */
  app.post("/v1/me/transfers", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    const transfer = parse(
      transferInput,
      await context.req.json().catch(() => undefined),
    );
    const accepted = await transfers.create(customer.id, {
      requestId: transfer.requestId,
      to: transfer.toAddress,
      symbol: transfer.token,
      amount: transfer.amount,
      beneficiaryName: transfer.beneficiaryName,
    });
    if (accepted.status === "failed" && !accepted.receiptSeq)
      return context.json({ ...accepted, status: "rejected" }, 422);
    return context.json(accepted, 202);
  });
  app.get("/v1/me/transfers", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    return context.json({
      transfers: await transfers.list(
        customer.id,
        parse(historyLimit, context.req.query("limit")),
      ),
    });
  });
  app.get("/v1/me/transfers/:id", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    return context.json(
      await transfers.get(
        customer.id,
        parse(transferId, context.req.param("id")),
      ),
    );
  });
  app.get("/v1/admin/customers", async (context) =>
    context.json({ customers: await store.listCustomers() }),
  );
  app.get("/v1/admin/transfers", async (context) =>
    context.json(
      await transfers.history(
        parse(historyLimit, context.req.query("limit")),
        context.req.query("before"),
      ),
    ),
  );
  app.get("/v1/admin/addresses", async (context) =>
    context.json({ addresses: await store.addresses() }),
  );
  app.post("/v1/admin/customers/:id/kyc/reject", async (context) =>
    context.json(
      await store.rejectCustomer(parse(customerId, context.req.param("id"))),
    ),
  );
  for (const action of registryActions) {
    const route = action === "register" ? "kyc/approve" : action;
    app.post(`/v1/admin/customers/:id/${route}`, async (context) => {
      const input = parse(
        z.strictObject({ requestId }),
        await context.req.json().catch(() => null),
      );
      const updated = await service.mutate(
        parse(customerId, context.req.param("id")),
        action,
        input.requestId,
      );
      const status = updated.customer.kycStatus;
      return context.json(
        {
          ...updated.customer,
          requestId: input.requestId,
          txHash: updated.txHash,
        },
        status === "registering" || status === "provisional" ? 202 : 200,
      );
    });
  }
  app.post("/v1/me/swaps/quote", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    if (!customer.address || customer.kycStatus !== "approved")
      throw new ServiceError(
        "KYC_REQUIRED",
        "An approved customer wallet is required",
        403,
      );
    const input = parse(
      quoteInput,
      await context.req.json().catch(() => undefined),
    );
    return context.json(
      await swaps.acquire(customer.id, customer.address, input),
      201,
    );
  });
  app.post("/v1/me/swaps", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    if (!customer.address || customer.kycStatus !== "approved")
      throw new ServiceError(
        "KYC_REQUIRED",
        "An approved customer wallet is required",
        403,
      );
    const input = parse(
      swapInput,
      await context.req.json().catch(() => undefined),
    );
    const row = await swaps.submit(customer.id, input.quoteId, input.requestId);
    return context.json(row, 202);
  });
  app.get("/v1/me/requests/:id", async (c) => {
    const customer = await session(c.req.header("Authorization"));
    const id = parse(requestId, c.req.param("id"));
    const request = await intents.status(customer.id, id);
    const read = async () => {
      const row =
        request.kind === "swap"
          ? await swaps.get(customer.id, request.resource)
          : await transfers.get(customer.id, request.resource);
      return { ...row, requestId: id };
    };
    const initial = await read();
    if (c.req.header("Accept") !== "text/event-stream") return c.json(initial);
    let stopped = false;
    return new Response(
      new ReadableStream({
        cancel() {
          stopped = true;
        },
        async start(controller) {
          const encoder = new TextEncoder();
          let latest = "";
          let row = initial;
          for (
            let i = 0;
            i < 120 && !stopped && !c.req.raw.signal.aborted;
            i++
          ) {
            const value = JSON.stringify(row);
            if (value !== latest) {
              controller.enqueue(encoder.encode(`data: ${value}\n\n`));
              latest = value;
            }
            if (
              [
                "failed",
                "confirmed",
                "expired",
                "cancelled",
                "rejected",
                "tr_expired",
                "tr_rejected",
              ].includes(row.status)
            )
              break;
            await new Promise((resolve) => setTimeout(resolve, 150));
            row = await read();
          }
          if (!stopped) controller.close();
        },
      }),
      {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
        },
      },
    );
  });
  app.get("/v1/me/swaps", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    const limit = parse(
      z.coerce.number().int().min(1).max(100).default(30),
      context.req.query("limit"),
    );
    return context.json({ swaps: await swaps.list(customer.id, limit) });
  });
  app.get("/v1/me/swaps/:id", async (context) => {
    const customer = await session(context.req.header("Authorization"));
    return context.json(
      await swaps.get(customer.id, parse(swapId, context.req.param("id"))),
    );
  });
  app.get("/v1/admin/swaps", async (context) =>
    context.json(await swaps.overview()),
  );
  app.post("/v1/admin/swaps/settings", async (context) =>
    context.json(
      await swaps.configure(
        parse(swapSettingsInput, await context.req.json().catch(() => null)),
      ),
    ),
  );
  const travelRoot = "/vasp/v1/travel-rule/transfers";
  const verified = (request: Request) =>
    verifyHttpRequest(request, travelRule.resolveVasp);

  app.post(travelRoot, async (context) => {
    const identity = await verified(context.req.raw);
    const input = parse(travelMessage, signedJson(identity.body));
    const body = JSON.stringify(
      await travelRule.receive(identity.vaspId, input, identity.timestamp),
    );
    const headers = await travelRule.responseHeaders(
      identity.digest,
      200,
      body,
    );
    return context.body(body, 200, {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
    });
  });
  app.get(`${travelRoot}/:refId`, async (context) => {
    const identity = await verified(context.req.raw);
    const refId = parse(refIdInput, context.req.param("refId"));
    const body = JSON.stringify(await travelRule.get(identity.vaspId, refId));
    const headers = await travelRule.responseHeaders(
      identity.digest,
      200,
      body,
    );
    return context.body(body, 200, {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
    });
  });
  app.post(`${travelRoot}/:refId/confirm`, async (context) => {
    const identity = await verified(context.req.raw);
    const refId = parse(refIdInput, context.req.param("refId"));
    const { txHash } = parse(confirmInput, signedJson(identity.body));
    await travelRule.confirm(identity.vaspId, refId, txHash);
    return context.body(
      null,
      204,
      await travelRule.responseHeaders(identity.digest, 204, ""),
    );
  });
  app.get("/v1/admin/travel-rule", async (context) => {
    const direction = parse(
      z.enum(["in", "out"]).optional(),
      context.req.query("direction"),
    );
    return context.json({ messages: await travelRule.list(direction) });
  });
  for (const action of ["approve", "reject"] as const) {
    app.post(`/v1/admin/travel-rule/:refId/${action}`, async (context) => {
      const refId = parse(refIdInput, context.req.param("refId"));
      return context.json(await travelRule.decide(refId, action));
    });
  }

  const alertId = z.string().regex(/^a_[0-9a-f]{32}$/);
  app.get("/v1/admin/alerts", async (context) => {
    const limit = parse(
      z.coerce.number().int().min(1).max(100).default(50),
      context.req.query("limit"),
    );
    return context.json({ alerts: await alerts.list(limit) });
  });
  app.post("/v1/admin/alerts/:id/request-freeze", async (context) =>
    context.json(await alerts.freeze(parse(alertId, context.req.param("id")))),
  );
  app.post("/v1/admin/alerts/:id/close", async (context) =>
    context.json(await alerts.close(parse(alertId, context.req.param("id")))),
  );
  return app;
}
