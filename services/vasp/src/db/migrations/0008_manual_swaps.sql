CREATE TABLE swap_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  rate text NOT NULL,
  enabled boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE swaps
  ALTER COLUMN maker_signature DROP NOT NULL,
  ADD COLUMN maker_nonce numeric(78, 0),
  ADD COLUMN request_id text UNIQUE,
  ADD COLUMN rate text;
--> statement-breakpoint
UPDATE swaps SET request_id = requests.id::text
FROM requests WHERE requests.kind = 'swap' AND requests.resource = swaps.id;
--> statement-breakpoint
UPDATE swaps SET status = 'expired' WHERE status = 'quoted';
