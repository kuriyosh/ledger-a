ALTER TABLE "indexer"."swaps" ADD COLUMN "recipient" bytea NOT NULL;
--> statement-breakpoint
CREATE INDEX "swaps_recipient" ON "indexer"."swaps" ("recipient","block_number","log_index");
