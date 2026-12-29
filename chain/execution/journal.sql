CREATE SCHEMA admission;

CREATE TABLE admission.journal (
    position bigint PRIMARY KEY CHECK (position >= 0),
    entry jsonb NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    CHECK (CASE WHEN position = 0 THEN entry ? 'genesis' ELSE entry ? 'admissions' END)
);
