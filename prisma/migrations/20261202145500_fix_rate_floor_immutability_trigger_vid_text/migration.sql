-- Fix PostgreSQL 42883 ("operator does not exist: text = uuid") in
-- clox_rate_floor_reject_immutable_child().
-- "RateFloorVersion"."id" and child "versionId" columns are TEXT, not UUID.

CREATE OR REPLACE FUNCTION clox_rate_floor_reject_immutable_child()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parent_status text;
  vid text;
BEGIN
  vid := COALESCE(NEW."versionId", OLD."versionId");
  SELECT "status"::text INTO parent_status
  FROM "RateFloorVersion"
  WHERE "id" = vid;

  IF parent_status IS NULL THEN
    -- Parent already gone (cascade cleanup of non-published) — allow.
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  IF parent_status IN ('PUBLISHED', 'RETIRED') THEN
    RAISE EXCEPTION
      'RATE_FLOOR_IMMUTABLE: cannot % % on % version %',
      TG_OP,
      TG_TABLE_NAME,
      parent_status,
      vid
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
