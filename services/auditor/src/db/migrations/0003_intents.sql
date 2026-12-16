CREATE TABLE intent_heads (
 vasp_id integer NOT NULL, position bigint NOT NULL, hash text NOT NULL, proof jsonb NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT now(), verified boolean NOT NULL DEFAULT false,
 PRIMARY KEY (vasp_id,position,hash)
);
--> statement-breakpoint
CREATE TABLE intent_pending (
 hash text PRIMARY KEY, vasp_id integer NOT NULL, since timestamptz NOT NULL DEFAULT now(), reason text NOT NULL
);
