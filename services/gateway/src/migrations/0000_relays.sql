CREATE TABLE relays (
 hash text PRIMARY KEY, vasp_id integer NOT NULL, request_id uuid NOT NULL, payer text NOT NULL,
 reserved bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 nonce bigint, submission jsonb, receipt jsonb, result jsonb, cost bigint,
 UNIQUE (vasp_id,request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_uncertain ON relays(payer) WHERE submission IS NOT NULL AND receipt IS NULL AND cost IS NULL;
