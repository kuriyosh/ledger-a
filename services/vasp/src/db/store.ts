import { createHash, randomBytes } from "node:crypto";
import type { openDatabase } from "@ledgera/shared/db";
import { ServiceError } from "@ledgera/shared/errors";
import { requestId } from "@ledgera/shared/intent";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { type Address, bytesToHex, getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { registryChain } from "../chain.ts";
import { claim } from "../intents.ts";
import type { createWalletVault } from "../wallet-vault.ts";
import { reservation, walletLock } from "./pending.ts";
import { customers, registryRequests, sessions, wallets } from "./schema.ts";

type Database = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type StoreDb = Database | Transaction;
type Vault = ReturnType<typeof createWalletVault>;
type CustomerInput = Pick<
  typeof customers.$inferInsert,
  | "familyName"
  | "givenName"
  | "dateOfBirth"
  | "country"
  | "addressLine"
  | "email"
>;
export type RegistryAction = (typeof registryRequests.$inferSelect)["action"];
export type RegistryRequest = typeof registryRequests.$inferSelect;
export type RegistryResult = {
  txHash?: Hex;
  errorCode?: string;
  success: boolean;
  blockNumber: bigint;
  blockHash: Hex;
};

const registryLock = sql`select pg_advisory_xact_lock(hashtext(current_schema() || ':registry-requests'))`;
const toBuffer = (hex: Hex) => Buffer.from(hex.slice(2), "hex");
const hashToken = (token: string) =>
  createHash("sha256").update(token).digest();
const columns = {
  id: customers.id,
  familyName: customers.familyName,
  givenName: customers.givenName,
  dateOfBirth: customers.dateOfBirth,
  country: customers.country,
  addressLine: customers.addressLine,
  email: customers.email,
  kycStatus: customers.kycStatus,
  createdAt: customers.createdAt,
  updatedAt: customers.updatedAt,
  walletAddress: wallets.address,
};

function view<Row extends { walletAddress: Buffer | null }>({
  walletAddress,
  ...customer
}: Row) {
  return {
    ...customer,
    address: walletAddress ? getAddress(bytesToHex(walletAddress)) : null,
  };
}

function loadCustomers(db: StoreDb) {
  return db
    .select(columns)
    .from(customers)
    .leftJoin(wallets, eq(customers.id, wallets.customerId));
}

async function loadCustomer(db: StoreDb, customerId: string) {
  const [row] = await loadCustomers(db).where(eq(customers.id, customerId));
  if (!row)
    throw new ServiceError("CUSTOMER_NOT_FOUND", "Customer not found", 404);
  return view(row);
}

export class VaspStore {
  private readonly db: Database;
  private readonly prefix: "A" | "B";
  private readonly vault: Vault;

  constructor(db: Database, prefix: "A" | "B", vault: Vault) {
    this.db = db;
    this.prefix = prefix;
    this.vault = vault;
  }

  async verifyWalletKey() {
    const [stored] = await this.db.select().from(wallets).limit(1);
    if (stored) {
      const address = getAddress(bytesToHex(stored.address));
      this.vault.recover(
        stored.customerId,
        address,
        stored.encryptedPrivateKey,
      );
    }
  }

  async createCustomer(customer: CustomerInput) {
    const {
      rows: [serial],
    } = await this.db.execute<{ number: string }>(
      sql`select nextval('customer_number_seq')::text as number`,
    );
    const id = `${this.prefix}-${serial.number.padStart(6, "0")}`;
    const [inserted] = await this.db
      .insert(customers)
      .values({ id, ...customer })
      .onConflictDoNothing({ target: customers.email })
      .returning({ id: customers.id, kycStatus: customers.kycStatus });
    if (!inserted)
      throw new ServiceError(
        "CUSTOMER_EXISTS",
        "Email address already registered",
        409,
      );
    return inserted;
  }

  async startSession(email: string, now = Date.now()) {
    const [customer] = await this.db
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.email, email));
    if (!customer)
      throw new ServiceError("CUSTOMER_NOT_FOUND", "Customer not found", 404);
    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(now + 86_400_000);
    await this.db.insert(sessions).values({
      customerId: customer.id,
      tokenHash: hashToken(token),
      expiresAt,
    });
    return { token, expiresAt };
  }

  async sessionCustomer(
    token: string,
    now = new Date(),
  ): Promise<string | undefined> {
    const [session] = await this.db
      .select({ id: sessions.customerId })
      .from(sessions)
      .where(
        and(
          eq(sessions.tokenHash, hashToken(token)),
          gt(sessions.expiresAt, now),
        ),
      );
    return session?.id;
  }

  customer(id: string) {
    return loadCustomer(this.db, id);
  }

  async listCustomers() {
    return (
      await loadCustomers(this.db).orderBy(
        asc(customers.createdAt),
        asc(customers.id),
      )
    ).map(view);
  }

  async customerAt(address: Address) {
    const [row] = await loadCustomers(this.db).where(
      eq(wallets.address, toBuffer(address)),
    );
    return row && view(row);
  }

  async addresses() {
    const rows = await this.db
      .select({
        address: wallets.address,
        id: customers.id,
        familyName: customers.familyName,
        givenName: customers.givenName,
      })
      .from(wallets)
      .innerJoin(customers, eq(wallets.customerId, customers.id))
      .where(eq(customers.kycStatus, "approved"))
      .orderBy(asc(customers.id));
    return rows.map((row) => ({
      ...row,
      address: getAddress(bytesToHex(row.address)),
    }));
  }

  async rejectCustomer(id: string) {
    return this.db.transaction(async (tx) => {
      await tx.execute(registryLock);
      const customer = await loadCustomer(tx, id);
      const [pending] = await tx
        .select({ customerId: registryRequests.customerId })
        .from(registryRequests)
        .where(eq(registryRequests.customerId, id));
      if (pending || customer.kycStatus === "approved") {
        throw new ServiceError(
          "INVALID_KYC_STATE",
          "Customer cannot be rejected in the current state",
          409,
        );
      }
      if (customer.kycStatus !== "rejected") {
        await tx
          .update(customers)
          .set({ kycStatus: "rejected", updatedAt: new Date() })
          .where(eq(customers.id, id));
      }
      return loadCustomer(tx, id);
    });
  }

  async walletSummary(
    customerId: string,
    address: Address,
    chain: Pick<ReturnType<typeof registryChain>, "reader" | "balances">,
  ) {
    return this.db.transaction(async (tx) => {
      await tx.execute(walletLock(customerId));
      const { reader } = chain;
      const base = await reader.snapshot(address);
      const balances = await chain.balances(address, base.hash);
      async function details(symbol: "JPYLA" | "USDLA") {
        const token = reader.tokens[symbol];
        const state = await reservation(
          tx,
          { customerId, token: toBuffer(token) },
          base.prevChainHash,
        );
        if (!state) return null;
        const { balance, frozen } = await reader.spendable(
          address,
          token,
          base.hash,
        );
        const available = balance - frozen - state.reserved;
        return {
          reserved: String(state.reserved),
          frozen: String(frozen),
          available: String(available > 0n ? available : 0n),
        };
      }
      return {
        ...balances,
        finalizedBlock: String(base.number),
        funds: { JPYLA: await details("JPYLA"), USDLA: await details("USDLA") },
      };
    });
  }

  async nextRegistryRequest(
    after?: string,
  ): Promise<RegistryRequest | undefined> {
    const [row] = await this.db
      .select()
      .from(registryRequests)
      .where(after ? gt(registryRequests.customerId, after) : undefined)
      .orderBy(asc(registryRequests.customerId))
      .limit(1);
    return row;
  }

  async prepareRegistry(
    id: string,
    action: RegistryAction,
    expiresInDays: number,
    sign: (
      address: Address,
      validUntil: Date,
    ) => Promise<Pick<RegistryRequest, "payload"> | undefined>,
    operation = requestId(),
  ): Promise<RegistryRequest | undefined> {
    return this.db.transaction(async (tx) => {
      await tx.execute(registryLock);
      await tx.execute(walletLock(id));
      const customer = await loadCustomer(tx, id);
      const previous = await claim(tx, operation, "admin", action, id, [
        id,
        action,
      ]);
      if (previous?.outcome) return;
      const [same] = await tx
        .select()
        .from(registryRequests)
        .where(eq(registryRequests.customerId, id));
      if (same?.requestId === operation) return same;
      async function unchanged() {
        await tx.execute(
          sql`update requests set outcome='{"txHash":null}' where id=${operation}`,
        );
        return undefined;
      }
      if (action === "register" && customer.kycStatus === "approved")
        return unchanged();
      if (
        action === "register"
          ? customer.kycStatus === "rejected"
          : customer.kycStatus !== "approved"
      ) {
        throw new ServiceError(
          "INVALID_KYC_STATE",
          "Customer cannot perform this Registry operation",
          409,
        );
      }
      if (same)
        throw new ServiceError(
          "REGISTRY_OPERATION_PENDING",
          "An operation for this customer is still pending",
          409,
        );

      const validUntil = new Date(
        Math.floor(Date.now() / 1000) * 1000 + expiresInDays * 86_400_000,
      );
      let address = customer.address;
      let registrationKey: Address | undefined;
      if (!address) {
        if (action !== "register")
          throw new Error("Approved customer has no wallet");
        const wallet = this.vault.create(id);
        address = wallet.address;
        registrationKey = wallet.signer;
        await tx.insert(wallets).values({
          customerId: id,
          address: toBuffer(address),
          encryptedPrivateKey: wallet.encrypted,
          validUntil,
        });
      }
      if (action === "register" && !registrationKey) {
        const [wallet] = await tx
          .select()
          .from(wallets)
          .where(eq(wallets.customerId, id));
        registrationKey = privateKeyToAccount(
          this.vault.recover(id, address, wallet.encryptedPrivateKey),
        ).address;
      }
      const signed = await sign(registrationKey ?? address, validUntil);
      if (!signed) return unchanged();
      // Admin operations may await finality together but must never sign competing successors.
      const [conflict] = await tx
        .select({ id: registryRequests.requestId })
        .from(registryRequests)
        .where(
          sql`${registryRequests.payload}->>'prevChainHash' = ${signed.payload.prevChainHash}`,
        )
        .limit(1);
      if (conflict)
        throw new ServiceError(
          "REGISTRY_OPERATION_PENDING",
          "Waiting for the previous admin operation to be included",
          409,
        );
      if (action === "register") {
        await tx
          .update(customers)
          .set({ kycStatus: "registering", updatedAt: new Date() })
          .where(eq(customers.id, id));
        await tx
          .update(wallets)
          .set({ validUntil })
          .where(eq(wallets.customerId, id));
      }
      const [pending] = await tx
        .insert(registryRequests)
        .values({ requestId: operation, customerId: id, action, ...signed })
        .returning();
      return pending;
    });
  }

  async updateRegistration(pending: RegistryRequest, included: boolean) {
    const status = included ? "provisional" : "registering";
    // A late observation must not overwrite finality or a later registration.
    await this.db.execute(sql`
      update customers set kyc_status=${status}, updated_at=now()
      where id=${pending.customerId} and kyc_status in ('registering', 'provisional')
        and kyc_status <> ${status}
        and exists (select 1 from registry_requests
          where customer_id=${pending.customerId} and request_id=${pending.requestId}
            and action='register')
    `);
  }

  async settleRegistry(pending: RegistryRequest, result?: RegistryResult) {
    return this.db.transaction(async (tx) => {
      await tx.execute(registryLock);
      await tx.execute(walletLock(pending.customerId));
      const [matched] = await tx
        .delete(registryRequests)
        .where(
          and(
            eq(registryRequests.customerId, pending.customerId),
            eq(registryRequests.requestId, pending.requestId),
          ),
        )
        .returning({ customerId: registryRequests.customerId });
      if (matched)
        await tx.execute(
          sql`update requests set outcome=${JSON.stringify({ txHash: result?.txHash ?? null, errorCode: result?.success ? undefined : (result?.errorCode ?? "REGISTRY_REJECTED") })} where id=${pending.requestId}`,
        );
      if (matched && result?.success && pending.action !== "register") {
        await tx.execute(
          sql`update wallets set suspended=${pending.action === "suspend"} where customer_id=${pending.customerId}`,
        );
      }
      if (matched && pending.action === "register") {
        await tx
          .update(customers)
          .set({
            kycStatus: result?.success ? "approved" : "error",
            updatedAt: new Date(),
          })
          .where(eq(customers.id, pending.customerId));
        if (result?.success) {
          if (!result.txHash) throw Error("Missing registration transaction");
          await tx
            .update(wallets)
            .set({
              registeredTxHash: toBuffer(result.txHash),
              registeredBlockNumber: result.blockNumber,
              registeredBlockHash: toBuffer(result.blockHash),
            })
            .where(eq(wallets.customerId, pending.customerId));
        }
      }
      return loadCustomer(tx, pending.customerId);
    });
  }
}
