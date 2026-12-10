ALTER TABLE "demo"."mint_requests" ALTER COLUMN "token" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "demo"."mint_requests" ALTER COLUMN "amount" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "demo"."mint_requests" ADD COLUMN "sender" bytea;
