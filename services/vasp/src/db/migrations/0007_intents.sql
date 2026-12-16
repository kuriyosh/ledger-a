CREATE TABLE requests (
 id uuid PRIMARY KEY, owner_id text NOT NULL, kind text NOT NULL, fingerprint text NOT NULL,
 resource text NOT NULL, outcome jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_swap_request ON requests(resource) WHERE kind='swap';
--> statement-breakpoint
CREATE TABLE intents (
 seq bigint PRIMARY KEY, id uuid NOT NULL UNIQUE REFERENCES requests(id), body jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE FUNCTION prevent_intent_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Intent records are append-only'; END $$;
--> statement-breakpoint
CREATE TRIGGER immutable_intents BEFORE UPDATE OR DELETE OR TRUNCATE ON intents FOR EACH STATEMENT EXECUTE FUNCTION prevent_intent_change();
--> statement-breakpoint
CREATE TABLE intent_results (id uuid PRIMARY KEY REFERENCES intents(id), result jsonb NOT NULL);
--> statement-breakpoint
ALTER TABLE registry_requests
 DROP COLUMN raw_tx, DROP COLUMN tx_hash, DROP COLUMN first_block,
 ADD COLUMN request_id uuid NOT NULL REFERENCES requests(id),
 ADD COLUMN payload jsonb NOT NULL, ADD COLUMN nonce numeric(78,0) NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX one_intent_payload ON intents ((body->'intent'->>'sender'), (body->'intent'->>'payloadHash'));
