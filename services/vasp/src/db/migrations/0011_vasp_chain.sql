DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM pending_transactions) THEN
    RAISE EXCEPTION 'Cannot merge pending signer chains into a VASP chain';
  END IF;
END $guard$;
--> statement-breakpoint
ALTER TABLE pending_transactions
  DROP CONSTRAINT pending_transactions_customer_id_fkey,
  ADD FOREIGN KEY (customer_id) REFERENCES wallets(customer_id),
  DROP CONSTRAINT pending_transactions_customer_id_prev_hash_key,
  ADD UNIQUE (prev_hash);
--> statement-breakpoint
DROP TABLE transfer_heads;
--> statement-breakpoint
CREATE TABLE vasp_chain (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  confirmed_hash text NOT NULL,
  anticipated_hash text NOT NULL,
  exclusive_request uuid REFERENCES intents(id),
  cancellation jsonb
);
--> statement-breakpoint
INSERT INTO vasp_chain (confirmed_hash, anticipated_hash)
  VALUES ('0x' || repeat('0',64), '0x' || repeat('0',64));
