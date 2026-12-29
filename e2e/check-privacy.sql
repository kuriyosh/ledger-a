DO $privacy$
DECLARE
  relation record;
  leaked boolean;
BEGIN
  IF EXISTS (SELECT 1 FROM vasp_a.pending_transactions) OR
     EXISTS (SELECT 1 FROM vasp_a.transfer_heads WHERE confirmed_hash <> anticipated_hash) OR
     NOT EXISTS (SELECT 1 FROM vasp_a.transfer_audit WHERE stage='CANCELLED') OR
     (SELECT count(*) FROM vasp_a.transfer_audit a JOIN vasp_a.intent_results r ON r.id=a.request_id
        WHERE a.stage='CONFIRMED' AND r.receipt IS NOT NULL AND r.ack IS NOT NULL) < 5 THEN
    RAISE EXCEPTION 'Incomplete transfer reconciliation or evidence';
  END IF;
  IF EXISTS (SELECT 1 FROM vasp_a.swaps s WHERE s.status='confirmed'
    AND (s.settled_in IS NULL OR s.settled_out IS NULL OR
      (SELECT count(*) FROM vasp_a.transfer_audit a WHERE a.request_id=s.request_id::uuid
        AND a.stage IN ('REQUESTED','SIGNED','SUBMITTED','ACCEPTED','CONFIRMED')) <> 5))
    OR (SELECT count(*) FROM indexer.swaps) < 5 THEN
    RAISE EXCEPTION 'Incomplete exchange settlement or evidence';
  END IF;
  FOR relation IN
    SELECT schemaname, tablename
    FROM pg_tables
    WHERE schemaname IN ('indexer', 'auditor', 'consortium', 'demo', 'gateway', 'admission')
  LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %I.%I AS row WHERE to_jsonb(row)::text LIKE $1 OR to_jsonb(row)::text LIKE $2)',
      relation.schemaname, relation.tablename
    ) INTO leaked USING '%LocalPrivacyTest%', '%@example.test%';
    IF leaked THEN
      RAISE EXCEPTION 'Unexpected customer name in %.%', relation.schemaname, relation.tablename;
    END IF;
  END LOOP;
END
$privacy$;
