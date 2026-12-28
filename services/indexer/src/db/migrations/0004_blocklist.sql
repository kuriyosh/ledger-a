CREATE TABLE "indexer"."blocklist_events" (
    "block_number" bigint NOT NULL REFERENCES "indexer"."blocks"("number") ON DELETE CASCADE,
    "log_index" integer NOT NULL,
    "tx_hash" bytea NOT NULL REFERENCES "indexer"."transactions"("hash") ON DELETE CASCADE,
    "account" bytea NOT NULL,
    "blocked" boolean NOT NULL,
    "actor" bytea NOT NULL,
    "reason" bytea NOT NULL,
    PRIMARY KEY ("block_number", "log_index")
);
--> statement-breakpoint
CREATE INDEX "blocklist_history" ON "indexer"."blocklist_events" ("account", "block_number", "log_index");
