ALTER TABLE wallets ADD COLUMN suspended boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE intents DROP COLUMN seq;
--> statement-breakpoint
ALTER TABLE registry_requests DROP COLUMN nonce;
--> statement-breakpoint
ALTER TABLE transfers DROP COLUMN forward_nonce;
--> statement-breakpoint
ALTER TABLE swaps DROP COLUMN forward_nonce, DROP COLUMN maker_nonce;
--> statement-breakpoint
ALTER TABLE intent_results ADD COLUMN ack jsonb NOT NULL, ADD COLUMN receipt jsonb;
--> statement-breakpoint
CREATE TABLE transfer_heads (
  customer_id text PRIMARY KEY REFERENCES wallets(customer_id),
  confirmed_hash text NOT NULL,
  anticipated_hash text NOT NULL,
  cancellation jsonb
);
--> statement-breakpoint
CREATE TABLE pending_transactions (
  transfer_id text PRIMARY KEY REFERENCES transfers(id),
  customer_id text NOT NULL REFERENCES transfer_heads(customer_id),
  prev_hash text NOT NULL,
  next_hash text NOT NULL,
  UNIQUE (customer_id, prev_hash)
);
--> statement-breakpoint
CREATE VIEW reserved_balances AS
  SELECT p.customer_id, t.token, sum(t.amount) AS amount
  FROM pending_transactions p JOIN transfers t ON t.id = p.transfer_id
  GROUP BY p.customer_id, t.token;
--> statement-breakpoint
CREATE TABLE transfer_audit (
  position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES requests(id),
  stage text NOT NULL,
  evidence jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(request_id, stage)
);
--> statement-breakpoint
CREATE TRIGGER immutable_transfer_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON transfer_audit FOR EACH STATEMENT EXECUTE FUNCTION prevent_intent_change();
--> statement-breakpoint
CREATE TRIGGER immutable_results BEFORE UPDATE OR DELETE OR TRUNCATE ON intent_results FOR EACH STATEMENT EXECUTE FUNCTION prevent_intent_change();
