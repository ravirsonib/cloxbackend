import {
  CombinationConfig,
  CompanyStatus,
  ComplianceDocStatus,
  ComplianceDocType,
  VehicleUnitRole,
} from '@prisma/client';
import {
  assertUnitsComplete,
  defaultCombinationConfigForClass,
  pickBestRwcDocForUnit,
  type CombinationConfigCode,
  type VehicleUnitRoleCode,
} from './vehicle-units.util';

export type CarrierReadinessVehicle = {
  id?: string;
  status: string;
  vehicleClass?: string | null;
  combinationConfig?: CombinationConfig | CombinationConfigCode | null;
  registration?: string | null;
  units?: Array<{
    role: VehicleUnitRole | VehicleUnitRoleCode;
    registration?: string | null;
    id?: string;
  }>;
};

export type CarrierReadinessDoc = {
  docType: ComplianceDocType;
  vehicleId?: string | null;
  vehicleUnitId?: string | null;
  status?: ComplianceDocStatus | string;
  expiresAt?: Date | null;
};

export type CarrierReadinessCompany = {
  status: CompanyStatus;
  stripeConnectPayoutsEnabled: boolean;
  abn: string | null;
  capabilities: string[];
  serviceRegionCodes: string[];
  vehicles: CarrierReadinessVehicle[];
  drivers: Array<{ status: string }>;
  complianceDocuments?: CarrierReadinessDoc[];
};

export type CarrierBidGoNoGo = {
  profileComplete: boolean;
  connectReady: boolean;
  fleetReady: boolean;
  driversReady: boolean;
  capabilitiesSet: boolean;
  opsApproved: boolean;
  canBid: boolean;
  netPayoutHint: string;
};

/** At least one ACTIVE driver (invite/pending alone does not unlock bidding). */
export function hasActiveCarrierDriver(company: { drivers: Array<{ status: string }> }): boolean {
  return company.drivers.some((d) => d.status === 'ACTIVE');
}

/**
 * True when at least one ACTIVE vehicle has registration + eligible
 * non-expired RWC/COI for every required combination unit.
 * Incomplete trucks (e.g. B-double missing Trailer 2) do not unlock bidding,
 * but they must not block the company when another truck is ready.
 * Company-level RWC does not count.
 */
export function activeVehiclesHaveRwc(company: {
  vehicles: CarrierReadinessVehicle[];
  complianceDocuments?: CarrierReadinessDoc[];
}): boolean {
  const activeVehicles = company.vehicles.filter((v) => v.status === 'ACTIVE' && v.id);
  if (activeVehicles.length < 1) return false;
  const rwcDocs = (company.complianceDocuments ?? []).filter(
    (d) =>
      d.docType === ComplianceDocType.RWC &&
      d.vehicleId &&
      d.status !== ComplianceDocStatus.EXPIRED &&
      d.status !== ComplianceDocStatus.REJECTED,
  );
  return activeVehicles.some((v) => {
    const config = (v.combinationConfig ??
      defaultCombinationConfigForClass(v.vehicleClass)) as CombinationConfigCode;
    const unitRows =
      v.units && v.units.length > 0
        ? v.units
        : [
            {
              role: 'POWERED' as VehicleUnitRoleCode,
              registration: v.registration,
              id: undefined as string | undefined,
            },
          ];
    const vehicleRwcs = rwcDocs.filter((d) => d.vehicleId === v.id);
    const completenessInput = unitRows.map((u) => {
      const role = u.role as VehicleUnitRoleCode;
      const rwc = pickBestRwcDocForUnit(
        vehicleRwcs.map((d) => ({
          status: String(d.status ?? 'UPLOADED'),
          expiresAt: d.expiresAt ?? null,
          vehicleUnitId: d.vehicleUnitId ?? null,
        })),
        u.id,
        role,
      );
      const effectiveRego = u.registration?.trim()
        ? u.registration
        : role === 'POWERED'
          ? v.registration
          : null;
      return {
        role,
        registration: effectiveRego,
        rwc: rwc ? { status: rwc.status, expiresAt: rwc.expiresAt ?? null } : null,
      };
    });
    return assertUnitsComplete(v.vehicleClass, config, completenessInput).ok;
  });
}

/** Single source of truth for carrier bid-eligibility (`canBid` + checklist booleans). */
export function evaluateCarrierBidGoNoGo(company: CarrierReadinessCompany): CarrierBidGoNoGo {
  const opsApproved = company.status === CompanyStatus.BID_ELIGIBLE;
  const connectOk = company.stripeConnectPayoutsEnabled;
  const fleetOk = activeVehiclesHaveRwc(company);
  const driversOk = hasActiveCarrierDriver(company);
  const profileOk = Boolean(company.abn);
  const capsOk = company.serviceRegionCodes.length >= 1;
  return {
    profileComplete: profileOk,
    connectReady: connectOk,
    fleetReady: fleetOk,
    driversReady: driversOk,
    capabilitiesSet: capsOk,
    opsApproved,
    canBid: opsApproved && connectOk && fleetOk && driversOk && profileOk && capsOk,
    netPayoutHint:
      'Carrier receives national carrier % of settlement gross (default 70%); CLOX pool nests Super/State/Local',
  };
}
