-- Automatic BEFORE INSERT triggers for CLOX Readable Reference Codes (refCode)
-- Guarantees every row inserted by any service, seed, or migration gets an atomic refCode.

CREATE OR REPLACE FUNCTION clox_assign_company_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    IF NEW.type = 'SENDER' THEN
      NEW."refCode" := 'SND-' || LPAD(nextval('seq_clox_sender')::text, 5, '0');
    ELSIF NEW.type = 'CARRIER' THEN
      NEW."refCode" := 'CAR-' || LPAD(nextval('seq_clox_carrier')::text, 5, '0');
    ELSE
      NEW."refCode" := 'ORG-' || LPAD(nextval('seq_clox_partner_org')::text, 5, '0');
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_company_ref_code ON "Company";
CREATE TRIGGER trg_company_ref_code
  BEFORE INSERT ON "Company"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_company_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_driver_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'DRV-' || LPAD(nextval('seq_clox_driver')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_driver_ref_code ON "Driver";
CREATE TRIGGER trg_driver_ref_code
  BEFORE INSERT ON "Driver"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_driver_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_vehicle_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'VEH-' || LPAD(nextval('seq_clox_vehicle')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vehicle_ref_code ON "Vehicle";
CREATE TRIGGER trg_vehicle_ref_code
  BEFORE INSERT ON "Vehicle"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_vehicle_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_receiver_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'RCV-' || LPAD(nextval('seq_clox_receiver')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_receiver_ref_code ON "SenderSavedAddress";
CREATE TRIGGER trg_receiver_ref_code
  BEFORE INSERT ON "SenderSavedAddress"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_receiver_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_job_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'JOB-' || TO_CHAR(COALESCE(NEW."createdAt", NOW()), 'YY') || '-' || LPAD(nextval('seq_clox_job')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_job_ref_code ON "Job";
CREATE TRIGGER trg_job_ref_code
  BEFORE INSERT ON "Job"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_job_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_trip_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'TRP-' || TO_CHAR(COALESCE(NEW."createdAt", NOW()), 'YY') || '-' || LPAD(nextval('seq_clox_trip')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_trip_ref_code ON "Trip";
CREATE TRIGGER trg_trip_ref_code
  BEFORE INSERT ON "Trip"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_trip_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_compliance_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    NEW."refCode" := 'CMP-' || TO_CHAR(COALESCE(NEW."createdAt", NOW()), 'YY') || '-' || LPAD(nextval('seq_clox_compliance')::text, 5, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_compliance_ref_code ON "ComplianceCase";
CREATE TRIGGER trg_compliance_ref_code
  BEFORE INSERT ON "ComplianceCase"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_compliance_ref_code();

CREATE OR REPLACE FUNCTION clox_assign_admin_ref_code() RETURNS trigger AS $$
BEGIN
  IF NEW."refCode" IS NULL THEN
    IF NEW.role = 'STATE_MASTER' THEN
      NEW."refCode" := 'STM-AU-' || LPAD(nextval('seq_clox_state_master')::text, 2, '0');
    ELSIF NEW.role = 'LOCAL_BDE' THEN
      NEW."refCode" := 'BDE-AU-' || LPAD(nextval('seq_clox_local_bde')::text, 2, '0');
    ELSE
      NEW."refCode" := 'ADM-' || LPAD(nextval('seq_clox_super_admin')::text, 4, '0');
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_admin_ref_code ON "AdminUser";
CREATE TRIGGER trg_admin_ref_code
  BEFORE INSERT ON "AdminUser"
  FOR EACH ROW EXECUTE FUNCTION clox_assign_admin_ref_code();
