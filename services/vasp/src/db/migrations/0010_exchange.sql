DROP TABLE quotes_issued;
--> statement-breakpoint
DROP TABLE swap_settings;
--> statement-breakpoint
ALTER TABLE swaps DROP COLUMN maker_signature,
  ADD COLUMN settled_in numeric(78, 0),
  ADD COLUMN settled_out numeric(78, 0);
