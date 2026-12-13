import { CompanyStatus, DriverStatus, VehicleStatus } from '@prisma/client';
import { evaluateDriverLicenceFields } from '../jobs/assignment-gates';
import {
  DEFAULT_VEHICLE_CLASSES,
  isVehicleAdequateForJob,
  isVehicleClassAdequate,
  type VehicleClassSpec,
} from '../jobs/job-pricing.util';

export type CarrierEligibilityVehicle = {
  vehicleClass: string | null;
  status: VehicleStatus;
  trailerBodyType?: string | null;
  hasMezzanineFloor?: boolean | null;
};

export type CarrierEligibilityDriver = {
  id?: string;
  status: DriverStatus;
  licenceClass?: string | null;
  licenceExpiry?: Date | null;
  nhvrAcknowledgedAt?: Date | null;
};

export type CarrierEligibilityCompany = {
  status: CompanyStatus;
  capabilities: string[];
  serviceRegionCodes: string[];
  homeRegion: { code: string } | null;
  referredByAdminUser?: {
    scopes?: Array<{
      region?: { code: string } | null;
      localTerritory?: { region?: { code: string } | null } | null;
    }>;
  } | null;
  vehicles: CarrierEligibilityVehicle[];
  /** When provided (e.g. board & bid checks), requires an active qualified driver paired with a matching vehicle. */
  drivers?: CarrierEligibilityDriver[];
};

export type CarrierEligibilityJob = {
  requiresDg: boolean;
  requiresReefer: boolean;
  requiresOversize: boolean;
  minVehicleClass: string | null;
  chargeableWeightKg?: number | null;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  requiredTrailerBodyType?: string | null;
  requiresMezzanineFloor?: boolean | null;
  originRegion: { code: string; enabled?: boolean } | null;
};

export type CarrierJobMatchResult = {
  eligible: boolean;
  nearMatch: boolean;
  nearMatchReason: string | null;
};

function formatClassLabel(
  code: string | null | undefined,
  classes: VehicleClassSpec[],
): string {
  if (!code) return 'suitable vehicle';
  const hit = classes.find((c) => c.code.toUpperCase() === code.toUpperCase());
  return hit?.name ?? code.replace(/_/g, ' ');
}

function vehicleFitsDimensions(
  vehicleClass: string | null | undefined,
  job: CarrierEligibilityJob,
  classes: VehicleClassSpec[],
): boolean {
  if (!vehicleClass) return false;
  const spec = classes.find((c) => c.code.toUpperCase() === vehicleClass.toUpperCase());
  if (!spec) return true;
  if (job.lengthCm != null && job.lengthCm > 0 && job.lengthCm > spec.maxLengthCm) return false;
  if (job.widthCm != null && job.widthCm > 0 && job.widthCm > spec.maxWidthCm) return false;
  if (job.heightCm != null && job.heightCm > 0 && job.heightCm > spec.maxHeightCm) return false;
  return true;
}

/**
 * Evaluate whether a carrier can legally haul a job:
 * - Region + company capabilities (DG / REEFER / OVERSIZE)
 * - At least one ACTIVE vehicle matching minVehicleClass (strict), weight, dimensions,
 *   requiredTrailerBodyType, and requiresMezzanineFloor
 * - When `company.drivers` is provided: at least one ACTIVE, unexpired driver whose
 *   AU licence class satisfies that matched vehicle's minLicenceClass.
 *
 * Returns `nearMatch: true` + plain-English `nearMatchReason` when region & capabilities
 * align but the carrier is missing a matching truck or qualified driver.
 */
export function evaluateCarrierJobMatch(
  company: CarrierEligibilityCompany,
  job: CarrierEligibilityJob,
  classes: VehicleClassSpec[] = DEFAULT_VEHICLE_CLASSES,
  now: Date = new Date(),
  options?: { skipEquipmentAndDriver?: boolean },
): CarrierJobMatchResult {
  if (job.originRegion?.enabled === false) {
    return { eligible: false, nearMatch: false, nearMatchReason: null };
  }
  if (job.requiresDg && !company.capabilities.includes('DG')) {
    return { eligible: false, nearMatch: false, nearMatchReason: null };
  }
  if (job.requiresReefer && !company.capabilities.includes('REEFER')) {
    return { eligible: false, nearMatch: false, nearMatchReason: null };
  }
  if (job.requiresOversize && !company.capabilities.includes('OVERSIZE')) {
    return { eligible: false, nearMatch: false, nearMatchReason: null };
  }
  const referrerRegions =
    company.referredByAdminUser?.scopes?.flatMap((s) => [
      ...(s.region?.code ? [s.region.code] : []),
      ...(s.localTerritory?.region?.code ? [s.localTerritory.region.code] : []),
    ]) ?? [];
  const regions = new Set([
    ...company.serviceRegionCodes,
    ...(company.homeRegion?.code ? [company.homeRegion.code] : []),
    ...referrerRegions,
  ]);
  if (job.originRegion?.code && !regions.has(job.originRegion.code)) {
    return { eligible: false, nearMatch: false, nearMatchReason: null };
  }

  const rankMap = Object.fromEntries(classes.map((c) => [c.code.toUpperCase(), c.rank]));
  const minLicenceMap = Object.fromEntries(
    classes.map((c) => [c.code.toUpperCase(), c.minLicenceClass]),
  );

  const activeVehicles = company.vehicles.filter((v) => v.status === VehicleStatus.ACTIVE);

  const classAdequateVehicles = activeVehicles.filter((v) => {
    if (!v.vehicleClass) return false;
    // Strict minimum class check when sender specified a minVehicleClass.
    if (job.minVehicleClass && !isVehicleClassAdequate(v.vehicleClass, job.minVehicleClass, rankMap)) {
      return false;
    }
    if (
      !isVehicleAdequateForJob(
        v.vehicleClass,
        job.minVehicleClass,
        job.chargeableWeightKg,
        classes,
      )
    ) {
      return false;
    }
    return vehicleFitsDimensions(v.vehicleClass, job, classes);
  });

  if (classAdequateVehicles.length === 0) {
    return {
      eligible: false,
      nearMatch: activeVehicles.length > 0 || (company.drivers?.length ?? 0) > 0,
      nearMatchReason: `Needs active ${formatClassLabel(job.minVehicleClass, classes)} or larger`,
    };
  }

  if (options?.skipEquipmentAndDriver) {
    return { eligible: true, nearMatch: false, nearMatchReason: null };
  }

  const equipmentMatchedVehicles = classAdequateVehicles.filter((v) => {
    if (
      job.requiredTrailerBodyType &&
      v.trailerBodyType?.toUpperCase() !== job.requiredTrailerBodyType.toUpperCase()
    ) {
      return false;
    }
    if (job.requiresMezzanineFloor && !v.hasMezzanineFloor) {
      return false;
    }
    return true;
  });

  if (equipmentMatchedVehicles.length === 0) {
    const reason = job.requiresMezzanineFloor
      ? 'Needs a trailer with Mezzanine Floor'
      : job.requiredTrailerBodyType
        ? `Needs a ${job.requiredTrailerBodyType.replace(/_/g, ' ')} trailer`
        : 'Vehicle equipment does not match job requirements';
    return {
      eligible: false,
      nearMatch: true,
      nearMatchReason: reason,
    };
  }

  // If drivers list is omitted (legacy unit tests), vehicle match alone suffices.
  if (company.drivers === undefined) {
    return { eligible: true, nearMatch: false, nearMatchReason: null };
  }

  const activeDrivers = company.drivers.filter((d) => d.status === DriverStatus.ACTIVE);
  if (activeDrivers.length === 0) {
    return {
      eligible: false,
      nearMatch: true,
      nearMatchReason: 'Needs an active driver to bid',
    };
  }

  // Must have at least one (matchedVehicle, activeDriver) pair where the driver can legally drive that vehicle.
  const hasValidPair = equipmentMatchedVehicles.some((v) =>
    activeDrivers.some(
      (d) =>
        evaluateDriverLicenceFields(
          {
            id: d.id ?? 'driver',
            status: d.status,
            licenceClass: d.licenceClass ?? null,
            licenceExpiry: d.licenceExpiry ?? null,
            nhvrAcknowledgedAt: d.nhvrAcknowledgedAt ?? null,
          },
          v.vehicleClass,
          now,
          minLicenceMap,
        ).ok,
    ),
  );

  if (!hasValidPair) {
    // Find lowest required licence across the carrier's matched vehicles for a helpful message.
    const requiredLicences = equipmentMatchedVehicles
      .map((v) => (v.vehicleClass ? minLicenceMap[v.vehicleClass.toUpperCase()] : null))
      .filter((x): x is string => Boolean(x));
    const licenceLabel = requiredLicences[0] ?? 'appropriate';
    return {
      eligible: false,
      nearMatch: true,
      nearMatchReason: `Needs an active ${licenceLabel}-licence driver`,
    };
  }

  return { eligible: true, nearMatch: false, nearMatchReason: null };
}

/**
 * Same rules as market board visibility: capabilities, origin region,
 * and at least one ACTIVE (vehicle, driver) pair adequate for class/weight/equipment/licence.
 */
export function carrierMatchesJob(
  company: CarrierEligibilityCompany,
  job: CarrierEligibilityJob,
  classes: VehicleClassSpec[] = DEFAULT_VEHICLE_CLASSES,
): boolean {
  return evaluateCarrierJobMatch(company, job, classes).eligible;
}

