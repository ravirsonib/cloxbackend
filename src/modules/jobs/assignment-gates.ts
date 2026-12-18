import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  CompanyStatus,
  ComplianceDocStatus,
  ComplianceDocType,
  DriverStatus,
  type PrismaClient,
} from '@prisma/client';
import { licenceCoversVehicleClass, loadVehicleClassMaps } from './job-pricing.util';

/** Strictly Ops-APPROVED compliance documents only (QA-CMP-01: never accept unreviewed UPLOADED/UNDER_REVIEW docs). */
export const USABLE_COMPLIANCE_DOC_STATUSES: ComplianceDocStatus[] = [
  ComplianceDocStatus.APPROVED,
];

export type DriverAssignmentFields = {
  id: string;
  status: DriverStatus;
  licenceClass: string | null;
  licenceExpiry: Date | null;
  nhvrAcknowledgedAt: Date | null;
};

export type AssignmentGateFailure = {
  ok: false;
  code: string;
  message: string;
};

export type AssignmentGateOk = { ok: true };

export type AssignmentGateResult = AssignmentGateOk | AssignmentGateFailure;

type PrismaDocClient = Pick<PrismaClient, 'complianceDocument'> & {
  company?: Pick<PrismaClient['company'], 'findUnique'>;
  vehicleUnit?: Pick<PrismaClient['vehicleUnit'], 'findMany'>;
};

export function evaluateDriverLicenceFields(
  driver: DriverAssignmentFields,
  vehicleClass: string | null | undefined,
  now: Date = new Date(),
  minLicenceMap?: Record<string, string>,
): AssignmentGateResult {
  if (driver.status !== DriverStatus.ACTIVE) {
    return {
      ok: false,
      code: 'DRIVER_NOT_ACTIVE',
      message: 'Active driver required',
    };
  }
  if (!driver.licenceExpiry || driver.licenceExpiry <= now) {
    return {
      ok: false,
      code: 'LICENCE_EXPIRED',
      message: 'Driver licence expired or missing expiry',
    };
  }
  if (!driver.nhvrAcknowledgedAt) {
    return {
      ok: false,
      code: 'NHVR_REQUIRED',
      message: 'Driver heavy vehicle safety acknowledgement required',
    };
  }
  if (!licenceCoversVehicleClass(driver.licenceClass, vehicleClass, minLicenceMap)) {
    return {
      ok: false,
      code: 'LICENCE_CLASS_MISMATCH',
      message: `Driver licence ${driver.licenceClass ?? 'none'} does not cover vehicle class ${vehicleClass}`,
    };
  }
  return { ok: true };
}

export async function hasUsableDriverLicenceDocument(
  prisma: PrismaDocClient,
  driverId: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (!prisma.complianceDocument?.findFirst) return false;
  const doc = await prisma.complianceDocument.findFirst({
    where: {
      driverId,
      docType: ComplianceDocType.DRIVER_LICENCE,
      status: { in: USABLE_COMPLIANCE_DOC_STATUSES },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { id: true },
  });
  return Boolean(doc);
}

export async function hasUsableVehicleRwcDocument(
  prisma: PrismaDocClient,
  vehicleId: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (!prisma.complianceDocument?.findFirst) return false;
  // Multi-unit check (QA-CMP-01): when vehicle has VehicleUnits (e.g. prime mover + trailers),
  // EVERY unit must have a valid APPROVED non-expired RWC.
  if (typeof prisma.vehicleUnit?.findMany === 'function') {
    const units = await prisma.vehicleUnit.findMany({
      where: { vehicleId },
      select: { id: true },
    });
    if (units.length > 0) {
      for (const unit of units) {
        const unitDoc = await prisma.complianceDocument.findFirst({
          where: {
            vehicleId,
            vehicleUnitId: unit.id,
            docType: ComplianceDocType.RWC,
            status: { in: USABLE_COMPLIANCE_DOC_STATUSES },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          select: { id: true },
        });
        if (!unitDoc) return false;
      }
      return true;
    }
  }
  const doc = await prisma.complianceDocument.findFirst({
    where: {
      vehicleId,
      docType: ComplianceDocType.RWC,
      status: { in: USABLE_COMPLIANCE_DOC_STATUSES },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { id: true },
  });
  return Boolean(doc);
}

export async function evaluateCarrierInsuranceGate(
  prisma: PrismaDocClient,
  companyId: string,
  now: Date = new Date(),
): Promise<AssignmentGateResult> {
  if (typeof prisma.company?.findUnique === 'function') {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { status: true },
    });
    if (
      company &&
      company.status !== CompanyStatus.BID_ELIGIBLE &&
      company.status !== CompanyStatus.ACTIVE
    ) {
      return {
        ok: false,
        code: 'CARRIER_NOT_ELIGIBLE',
        message: `Carrier company is ${company.status} and cannot operate trips`,
      };
    }
  }
  if (!prisma.complianceDocument?.findFirst) return { ok: true };
  for (const docType of [
    ComplianceDocType.PUBLIC_LIABILITY,
    ComplianceDocType.CARGO_INSURANCE,
  ]) {
    const doc = await prisma.complianceDocument.findFirst({
      where: {
        companyId,
        docType,
        status: { in: USABLE_COMPLIANCE_DOC_STATUSES },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { id: true },
    });
    if (!doc) {
      return {
        ok: false,
        code: 'CARRIER_INSURANCE_EXPIRED',
        message: `Carrier ${docType} insurance is missing, unapproved, or expired`,
      };
    }
  }
  return { ok: true };
}

export async function evaluateAssignmentCompliance(
  prisma: PrismaDocClient,
  params: {
    driver: DriverAssignmentFields;
    vehicleId: string | null | undefined;
    vehicleClass: string | null | undefined;
    companyId?: string | null;
  },
  now: Date = new Date(),
): Promise<AssignmentGateResult> {
  if (params.companyId) {
    const insuranceGate = await evaluateCarrierInsuranceGate(prisma, params.companyId, now);
    if (!insuranceGate.ok) return insuranceGate;
  }

  const { minLicenceMap } = await loadVehicleClassMaps(
    prisma as Parameters<typeof loadVehicleClassMaps>[0],
  );
  const licenceFields = evaluateDriverLicenceFields(
    params.driver,
    params.vehicleClass,
    now,
    minLicenceMap,
  );
  if (!licenceFields.ok) return licenceFields;

  const hasLicenceDoc = await hasUsableDriverLicenceDocument(
    prisma,
    params.driver.id,
    now,
  );
  if (!hasLicenceDoc) {
    return {
      ok: false,
      code: 'DRIVER_LICENCE_DOC_REQUIRED',
      message: 'Driver licence document upload required',
    };
  }

  if (params.vehicleId) {
    const hasRwc = await hasUsableVehicleRwcDocument(prisma, params.vehicleId, now);
    if (!hasRwc) {
      return {
        ok: false,
        code: 'VEHICLE_RWC_REQUIRED',
        message: 'Vehicle roadworthy certificate (RWC) required',
      };
    }
  }

  return { ok: true };
}

export function throwAssignmentGate(
  failure: AssignmentGateFailure,
  mode: 'badRequest' | 'forbidden' = 'badRequest',
): never {
  const body = { message: failure.message, code: failure.code };
  if (mode === 'forbidden') {
    throw new ForbiddenException(body);
  }
  throw new BadRequestException(body);
}

export async function assertAssignmentCompliance(
  prisma: PrismaDocClient,
  params: {
    driver: DriverAssignmentFields;
    vehicleId: string | null | undefined;
    vehicleClass: string | null | undefined;
    companyId?: string | null;
  },
  mode: 'badRequest' | 'forbidden' = 'badRequest',
  now: Date = new Date(),
): Promise<void> {
  const result = await evaluateAssignmentCompliance(prisma, params, now);
  if (!result.ok) throwAssignmentGate(result, mode);
}
