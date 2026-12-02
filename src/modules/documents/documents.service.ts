import { createHash, randomUUID } from 'crypto';
import { createReadStream, existsSync, mkdirSync, type ReadStream } from 'fs';
import { access, mkdir, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AdminUserStatus,
  CompanyStatus,
  CompanyType,
  ComplianceCaseStatus,
  ComplianceCaseType,
  ComplianceDocStatus,
  JobStatus,
  NotificationType,
} from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import type { AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import {
  AuditAction,
  AdminRole,
  ComplianceDocType,
  type ConfirmDocumentInput,
  type CreateUploadIntentInput,
} from '../../shared/types';
import { AttributionService } from '../../common/services/attribution.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { InAppNotificationsService } from '../notifications/in-app-notifications.service';
import { ScopeService } from '../../common/services/scope.service';

const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

/** Camera / OS quirks: image/jpg, empty, or octet-stream vs declared intent. */
function normalizeUploadMime(mime: string | null | undefined): string {
  const value = (mime ?? '').toLowerCase().trim();
  if (value === 'image/jpg' || value === 'image/pjpeg') return 'image/jpeg';
  return value;
}

function mimeMatchesIntent(declared: string | null | undefined, actual: string | null | undefined): boolean {
  if (!declared) return true;
  const want = normalizeUploadMime(declared);
  const got = normalizeUploadMime(actual);
  if (!got || got === 'application/octet-stream') return true;
  return got === want;
}

const ADMIN_PARTNER_DOC_TYPES: readonly string[] = [
  ComplianceDocType.ABN_EXTRACT,
  ComplianceDocType.GOVERNMENT_ID,
  ComplianceDocType.MASTER_ADMIN_AGREEMENT,
  ComplianceDocType.OTHER,
];

const PARTNER_ONBOARDING_STATUSES: readonly AdminUserStatus[] = [
  AdminUserStatus.INVITED,
  AdminUserStatus.PENDING_DOCS,
  AdminUserStatus.PENDING_REVIEW,
];

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppEnv, true>,
    private readonly audit: AuditService,
    private readonly scope: ScopeService,
    private readonly attribution: AttributionService,
    @Optional() private readonly inbox?: InAppNotificationsService,
  ) {}

  private ensureDatabase() {
    if (!this.prisma.isConnected()) {
      throw new ServiceUnavailableException('Database is unavailable');
    }
  }

  private storageRoot() {
    return resolve(this.config.get('STORAGE_LOCAL_DIR', { infer: true }));
  }

  private absolutePath(storageKey: string) {
    const root = this.storageRoot();
    const full = resolve(root, storageKey);
    if (!full.startsWith(root)) {
      throw new BadRequestException('Invalid storage key');
    }
    return full;
  }

  private async assertCompanyAccess(
    principal: AuthenticatedPrincipal,
    companyId: string,
  ) {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      include: { homeRegion: true },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }

    if (principal.kind === 'admin') {
      const self = await this.prisma.adminUser.findUnique({
        where: { id: principal.id },
        select: { id: true, companyId: true, status: true, role: true },
      });
      if (
        self?.companyId === companyId &&
        company.type === CompanyType.ADMIN_PARTNER &&
        (self.role === AdminRole.STATE_MASTER || self.role === AdminRole.LOCAL_BDE) &&
        PARTNER_ONBOARDING_STATUSES.includes(self.status)
      ) {
        return company;
      }

      if (
        principal.adminStatus &&
        principal.adminStatus !== AdminUserStatus.ACTIVE &&
        (principal.role === AdminRole.STATE_MASTER || principal.role === AdminRole.LOCAL_BDE)
      ) {
        throw new ForbiddenException(
          'Ops document access requires Super Admin approval',
        );
      }

      const regionCode = company.homeRegion?.code;
      if (regionCode) {
        this.scope.assertRegionAccess(principal, regionCode);
      } else if (principal.role !== AdminRole.SUPER_ADMIN) {
        throw new ForbiddenException('Company has no region — Super only');
      }
      await this.assertAdminTerritoryForCompany(principal, company);
      return company;
    }

    const user = await this.prisma.user.findUnique({ where: { id: principal.id } });
    if (!user || user.companyId !== companyId) {
      throw new ForbiddenException('Not a member of this company');
    }
    return company;
  }

  /**
   * Local BDE: book-of-business isolation (referredBy = self).
   * Same territory alone is not enough when multiple Locals share a territory.
   */
  private assertAdminTerritoryForCompany(
    principal: AuthenticatedPrincipal,
    company: { referredByAdminUserId?: string | null },
  ) {
    if (principal.role !== AdminRole.LOCAL_BDE) return;
    this.attribution.assertLocalOwnsCompany(principal, {
      referredByAdminUserId: company.referredByAdminUserId ?? null,
    });
  }

  /** Drivers may only upload their own licence docs — not company KYB packs. */
  private assertUploadRoleAllowed(
    principal: AuthenticatedPrincipal,
    input: { docType: string },
    companyType?: CompanyType,
  ) {
    if (principal.kind === 'admin') {
      if (companyType === CompanyType.ADMIN_PARTNER) {
        if (!ADMIN_PARTNER_DOC_TYPES.includes(input.docType)) {
          throw new ForbiddenException(
            'Admin partners may only upload KYB pack documents (ABN, ID, Master Admin Agreement)',
          );
        }
      }
      return;
    }
    if (principal.role === 'DRIVER') {
      const allowed: string[] = [
        ComplianceDocType.DRIVER_LICENCE,
        ComplianceDocType.SELFIE,
        ComplianceDocType.GOVERNMENT_ID,
        ComplianceDocType.NHVR,
        ComplianceDocType.BFM_CERTIFICATE,
        ComplianceDocType.DG_LICENCE,
        /** Evidence for trip exceptions (breakdown photo). */
        ComplianceDocType.OTHER,
      ];
      if (!allowed.includes(input.docType)) {
        throw new ForbiddenException('Drivers cannot upload company KYB documents');
      }
      return;
    }
    if (
      principal.role !== 'SENDER' &&
      principal.role !== 'TRANSPORT_COMPANY'
    ) {
      throw new ForbiddenException('Insufficient role for document upload');
    }
  }

  private async assertDriverOwnsDoc(
    principal: AuthenticatedPrincipal,
    doc: { driverId: string | null; docType: string },
  ) {
    if (principal.kind !== 'user' || principal.role !== 'DRIVER') return;
    const self = await this.prisma.driver.findUnique({
      where: { userId: principal.id },
      select: { id: true },
    });
    if (!self) {
      throw new ForbiddenException('Driver profile required');
    }
    if (doc.driverId !== self.id) {
      throw new ForbiddenException('Cannot access another driver document');
    }
  }

  private async assertDocActionAllowed(
    principal: AuthenticatedPrincipal,
    doc: { docType: string; driverId?: string | null; companyId?: string | null },
  ) {
    let companyType: CompanyType | undefined;
    if (
      doc.companyId &&
      doc.docType === ComplianceDocType.DG_LICENCE &&
      this.prisma.company?.findUnique
    ) {
      const company = await this.prisma.company.findUnique({
        where: { id: doc.companyId },
        select: { type: true },
      });
      companyType = company?.type;
    }
    this.assertUploadRoleAllowed(principal, { docType: doc.docType }, companyType);
  }

  /** Company members (carrier/sender) and Ops may read; drivers only their own allowed types; cross-party read allowed for DG job/bid documents. */
  private async assertDocReadAllowed(
    principal: AuthenticatedPrincipal,
    doc: { id: string; companyId: string | null; driverId: string | null; docType: string },
  ) {
    if (!doc.companyId) {
      throw new NotFoundException('Document not found');
    }
    if (
      principal.kind === 'user' &&
      doc.docType === ComplianceDocType.DG_LICENCE &&
      this.prisma.user?.findUnique
    ) {
      const user = await this.prisma.user.findUnique({
        where: { id: principal.id },
        select: { id: true, companyId: true, role: true },
      });
      if (user?.companyId && user.companyId !== doc.companyId) {
        if (principal.role === 'TRANSPORT_COMPANY' && this.prisma.job?.findFirst) {
          const sharedJob = await this.prisma.job.findFirst({
            where: {
              dgDocument: { id: doc.id },
              OR: [
                { status: { in: [JobStatus.PUBLISHED, JobStatus.BIDDING] } },
                { proposals: { some: { carrierCompanyId: user.companyId } } },
                { assignment: { carrierCompanyId: user.companyId } },
              ],
            },
            select: { id: true },
          });
          if (sharedJob) return;
        }
        if (principal.role === 'SENDER' && this.prisma.proposal?.findFirst) {
          const sharedProposal = await this.prisma.proposal.findFirst({
            where: {
              job: { senderCompanyId: user.companyId },
              OR: [
                { dgDocumentId: doc.id },
                ...(doc.docType === ComplianceDocType.DG_LICENCE
                  ? [{ carrierCompanyId: doc.companyId }]
                  : []),
              ],
            },
            select: { id: true },
          });
          if (sharedProposal) return;
        }
      }
    }
    await this.assertCompanyAccess(principal, doc.companyId);
    await this.assertDriverOwnsDoc(principal, doc);
    if (principal.kind === 'user' && principal.role === 'DRIVER') {
      this.assertUploadRoleAllowed(principal, { docType: doc.docType });
    }
  }

  private mapDocumentMeta(
    doc: {
      id: string;
      companyId: string | null;
      driverId: string | null;
      vehicleId: string | null;
      vehicleUnitId?: string | null;
      docType: string;
      status: ComplianceDocStatus;
      mimeType: string | null;
      sizeBytes: number | null;
      originalFilename: string | null;
      contentHash: string | null;
      expiresAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    },
    links?: {
      vehicleRegistration?: string | null;
      vehicleLabel?: string | null;
      vehicleUnitRole?: string | null;
      driverName?: string | null;
      driverEmail?: string | null;
    },
  ) {
    const ownerKind = doc.vehicleId
      ? ('fleet' as const)
      : doc.driverId
        ? ('driver' as const)
        : ('company' as const);
    return {
      id: doc.id,
      companyId: doc.companyId,
      driverId: doc.driverId,
      vehicleId: doc.vehicleId,
      vehicleUnitId: doc.vehicleUnitId ?? null,
      vehicleUnitRole: links?.vehicleUnitRole ?? null,
      docType: doc.docType,
      status: doc.status,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      originalFilename: doc.originalFilename,
      contentHash: doc.contentHash,
      expiresAt: doc.expiresAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      ownerKind,
      vehicleRegistration: links?.vehicleRegistration ?? null,
      vehicleLabel: links?.vehicleLabel ?? null,
      driverName: links?.driverName ?? null,
      driverEmail: links?.driverEmail ?? null,
    };
  }

  private async resolveLinkedIds(
    principal: AuthenticatedPrincipal,
    input: CreateUploadIntentInput,
  ): Promise<{
    vehicleId: string | null;
    driverId: string | null;
    vehicleUnitId: string | null;
  }> {
    let vehicleId = input.vehicleId ?? null;
    let driverId = input.driverId ?? null;
    let vehicleUnitId = input.vehicleUnitId ?? null;

    if (vehicleId) {
      const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId } });
      if (!vehicle || vehicle.companyId !== input.companyId) {
        throw new BadRequestException('vehicleId must belong to companyId');
      }
    }

    if (vehicleUnitId) {
      const unit = await this.prisma.vehicleUnit.findUnique({
        where: { id: vehicleUnitId },
        include: { vehicle: { select: { id: true, companyId: true } } },
      });
      if (!unit || unit.vehicle.companyId !== input.companyId) {
        throw new BadRequestException('vehicleUnitId must belong to companyId');
      }
      if (vehicleId && vehicleId !== unit.vehicleId) {
        throw new BadRequestException('vehicleUnitId must belong to vehicleId');
      }
      vehicleId = unit.vehicleId;
    } else if (vehicleId && input.vehicleUnitRole) {
      const unit = await this.prisma.vehicleUnit.findUnique({
        where: {
          vehicleId_role: {
            vehicleId,
            role: input.vehicleUnitRole as never,
          },
        },
      });
      if (!unit) {
        throw new BadRequestException(
          `No ${input.vehicleUnitRole} unit found for this vehicle — save combination units first`,
        );
      }
      vehicleUnitId = unit.id;
    }

    if (driverId) {
      const driver = await this.prisma.driver.findUnique({ where: { id: driverId } });
      if (!driver || driver.companyId !== input.companyId) {
        throw new BadRequestException('driverId must belong to companyId');
      }
    }

    if (principal.kind === 'user' && principal.role === 'DRIVER') {
      const self = await this.prisma.driver.findUnique({
        where: { userId: principal.id },
        select: { id: true, companyId: true },
      });
      if (!self || self.companyId !== input.companyId) {
        throw new ForbiddenException('Driver not in company');
      }
      if (driverId && driverId !== self.id) {
        throw new ForbiddenException('Drivers may only attach their own driverId');
      }
      driverId = self.id;
      if (vehicleId) {
        throw new ForbiddenException('Drivers cannot attach vehicleId');
      }
    }

    if (input.docType === ComplianceDocType.RWC && vehicleId && !vehicleUnitId) {
      // Backward compatible: default RWC without unit → POWERED unit when present.
      const powered = await this.prisma.vehicleUnit.findUnique({
        where: {
          vehicleId_role: { vehicleId, role: 'POWERED' as never },
        },
        select: { id: true },
      });
      vehicleUnitId = powered?.id ?? null;
    }

    if (input.docType === ComplianceDocType.RWC && !vehicleId) {
      // Company-level RWC allowed; expiry watchdog suspends entire fleet.
      // Prefer per-vehicle when UI supplies vehicleId.
    }

    return { vehicleId, driverId, vehicleUnitId };
  }

  async createUploadIntent(
    principal: AuthenticatedPrincipal,
    input: CreateUploadIntentInput,
  ) {
    this.ensureDatabase();

    if (!ALLOWED_MIME.has(input.mimeType)) {
      throw new BadRequestException(
        'Unsupported file type. Please use PDF, JPEG, PNG, or WebP.',
      );
    }
    if (input.sizeBytes > 10 * 1024 * 1024) {
      throw new BadRequestException(
        'This file is too large. Please choose a file under 10 MB.',
      );
    }

    const company = await this.assertCompanyAccess(principal, input.companyId);
    this.assertUploadRoleAllowed(principal, input, company.type);
    const linked = await this.resolveLinkedIds(principal, input);

    const documentId = randomUUID();
    const ext =
      input.mimeType === 'application/pdf'
        ? 'pdf'
        : input.mimeType === 'image/png'
          ? 'png'
          : input.mimeType === 'image/webp'
            ? 'webp'
            : 'jpg';
    const storageKey = join(input.companyId, `${documentId}.${ext}`).replace(/\\/g, '/');

    const doc = await this.prisma.complianceDocument.create({
      data: {
        id: documentId,
        companyId: input.companyId,
        vehicleId: linked.vehicleId,
        vehicleUnitId: linked.vehicleUnitId,
        driverId: linked.driverId,
        docType: input.docType,
        status: ComplianceDocStatus.UPLOAD_PENDING,
        storageKey,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        originalFilename: input.originalFilename,
        uploadedByUserId: principal.kind === 'user' ? principal.id : null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.DOC_UPLOAD_INTENT,
      actorAdminId: principal.kind === 'admin' ? principal.id : undefined,
      actorUserId: principal.kind === 'user' ? principal.id : undefined,
      entityType: 'ComplianceDocument',
      entityId: doc.id,
      metadata: { docType: doc.docType, mimeType: doc.mimeType },
    });

    const apiPrefix = this.config.get('API_PREFIX', { infer: true });
    return {
      id: doc.id,
      status: doc.status,
      storageKey: doc.storageKey,
      /** Multipart field name `file` — local stand-in for signed URL. */
      uploadUrl: `/${apiPrefix}/documents/${doc.id}/content`,
      uploadField: 'file',
      maxBytes: 10 * 1024 * 1024,
      allowedMimeTypes: [...ALLOWED_MIME],
    };
  }

  async putContent(
    principal: AuthenticatedPrincipal,
    documentId: string,
    file: { buffer: Buffer; mimetype: string; size: number; originalname: string } | undefined,
  ) {
    this.ensureDatabase();

    if (!file?.buffer?.length) {
      throw new BadRequestException('No file was received. Please try uploading again.');
    }

    const doc = await this.prisma.complianceDocument.findUnique({
      where: { id: documentId },
    });
    if (!doc || !doc.companyId || !doc.storageKey) {
      throw new NotFoundException('Document not found');
    }
    if (doc.status !== ComplianceDocStatus.UPLOAD_PENDING) {
      throw new BadRequestException('Document is not awaiting upload');
    }

    await this.assertCompanyAccess(principal, doc.companyId);
    await this.assertDocActionAllowed(principal, doc);
    await this.assertDriverOwnsDoc(principal, doc);

    if (!mimeMatchesIntent(doc.mimeType, file.mimetype)) {
      throw new BadRequestException(
        'This file type does not match what was selected. Please try again with a document or photo.',
      );
    }
    // Platform ceiling is 10MB; declared intent size is advisory (clients may recompress).
    const maxBytes = 10 * 1024 * 1024;
    if (file.size > maxBytes) {
      throw new BadRequestException(
        'This file is too large. Please choose a file under 10 MB.',
      );
    }

    const fullPath = this.absolutePath(doc.storageKey);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, file.buffer);

    const contentHash = createHash('sha256').update(file.buffer).digest('hex');

    const updated = await this.prisma.complianceDocument.update({
      where: { id: doc.id },
      data: {
        status: ComplianceDocStatus.UPLOADED,
        contentHash,
        sizeBytes: file.size,
        originalFilename: file.originalname || doc.originalFilename,
      },
    });

    await this.audit.recordPlatform({
      action: AuditAction.DOC_UPLOADED,
      actorAdminId: principal.kind === 'admin' ? principal.id : undefined,
      actorUserId: principal.kind === 'user' ? principal.id : undefined,
      entityType: 'ComplianceDocument',
      entityId: updated.id,
      metadata: { contentHash, sizeBytes: file.size },
    });

    return {
      id: updated.id,
      status: updated.status,
      contentHash: updated.contentHash,
      sizeBytes: updated.sizeBytes,
    };
  }

  async confirm(
    principal: AuthenticatedPrincipal,
    documentId: string,
    input: ConfirmDocumentInput,
  ) {
    this.ensureDatabase();

    const doc = await this.prisma.complianceDocument.findUnique({
      where: { id: documentId },
    });
    if (!doc || !doc.companyId) {
      throw new NotFoundException('Document not found');
    }
    await this.assertCompanyAccess(principal, doc.companyId);
    await this.assertDocActionAllowed(principal, doc);
    await this.assertDriverOwnsDoc(principal, doc);

    if (doc.status !== ComplianceDocStatus.UPLOADED) {
      throw new BadRequestException('Document must be uploaded before confirm');
    }
    if (!doc.contentHash || doc.contentHash.toLowerCase() !== input.contentHash.toLowerCase()) {
      throw new BadRequestException('contentHash mismatch');
    }

    const updated = await this.prisma.complianceDocument.update({
      where: { id: doc.id },
      data: { status: ComplianceDocStatus.UPLOADED },
    });

    await this.audit.recordPlatform({
      action: AuditAction.DOC_CONFIRMED,
      actorAdminId: principal.kind === 'admin' ? principal.id : undefined,
      actorUserId: principal.kind === 'user' ? principal.id : undefined,
      entityType: 'ComplianceDocument',
      entityId: updated.id,
    });

    if (
      updated.docType === ComplianceDocType.RWC &&
      updated.vehicleId &&
      updated.companyId
    ) {
      await this.attachVehicleRwcToFleetCaseIfBidEligible(updated.companyId, updated.id);
    }

    if (
      updated.driverId &&
      updated.companyId &&
      updated.docType !== ComplianceDocType.SELFIE
    ) {
      await this.attachDriverDocToReviewCaseIfCarrier(
        updated.companyId,
        updated.driverId,
        updated.id,
      );
    }

    if (
      updated.docType === ComplianceDocType.DG_LICENCE &&
      updated.companyId
    ) {
      const carrier = await this.prisma.company.findUnique({
        where: { id: updated.companyId },
        select: { id: true, type: true, capabilities: true },
      });
      if (
        carrier &&
        carrier.type === CompanyType.CARRIER &&
        !carrier.capabilities.includes('DG')
      ) {
        await this.prisma.company.update({
          where: { id: carrier.id },
          data: { capabilities: [...carrier.capabilities, 'DG'] },
        });
      }
    }

    return {
      id: updated.id,
      status: updated.status,
      contentHash: updated.contentHash,
      mimeType: updated.mimeType,
      sizeBytes: updated.sizeBytes,
    };
  }

  /**
   * After KYB, new/replaced per-vehicle RWCs open (or join) CARRIER_FLEET_RWC for Ops
   * without changing company BID_ELIGIBLE. Also attaches orphan UPLOADED vehicle RWCs.
   */
  private async attachVehicleRwcToFleetCaseIfBidEligible(
    companyId: string,
    documentId: string,
  ) {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        status: true,
        homeRegionId: true,
        type: true,
        legalName: true,
      },
    });
    if (!company || company.type !== CompanyType.CARRIER) return;
    if (company.status !== CompanyStatus.BID_ELIGIBLE) return;

    let fleetCase = await this.prisma.complianceCase.findFirst({
      where: {
        companyId,
        caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
        status: {
          in: [
            ComplianceCaseStatus.OPEN,
            ComplianceCaseStatus.INFO_REQUESTED,
            ComplianceCaseStatus.ESCALATED,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    let shouldNotifyOps = false;
    if (!fleetCase) {
      fleetCase = await this.prisma.complianceCase.create({
        data: {
          companyId,
          caseType: ComplianceCaseType.CARRIER_FLEET_RWC,
          status: ComplianceCaseStatus.OPEN,
          regionId: company.homeRegionId,
        },
      });
      shouldNotifyOps = true;
    } else if (fleetCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
      fleetCase = await this.prisma.complianceCase.update({
        where: { id: fleetCase.id },
        data: {
          status: ComplianceCaseStatus.OPEN,
          decisionNote: null,
        },
      });
      shouldNotifyOps = true;
    }

    const orphanRwcs = await this.prisma.complianceDocument.findMany({
      where: {
        companyId,
        docType: ComplianceDocType.RWC,
        vehicleId: { not: null },
        status: ComplianceDocStatus.UPLOADED,
        OR: [{ caseId: null }, { id: documentId }],
      },
      select: { id: true },
    });
    const ids = [...new Set([documentId, ...orphanRwcs.map((d) => d.id)])];
    await this.prisma.complianceDocument.updateMany({
      where: { id: { in: ids } },
      data: {
        caseId: fleetCase.id,
        status: ComplianceDocStatus.UNDER_REVIEW,
      },
    });

    if (shouldNotifyOps && this.inbox) {
      void this.inbox.notifyComplianceCaseToOps({
        caseId: fleetCase.id,
        regionId: fleetCase.regionId ?? company.homeRegionId,
        type: NotificationType.FLEET_RWC_REVIEW_OPENED,
        title: `RWC review: ${company.legalName || 'Carrier'}`,
        body: 'Fleet vehicle RWC submitted for Ops review.',
      });
    }
  }

  /**
   * Driver documents uploaded via /documents/upload or driver onboarding open (or join)
   * CARRIER_DRIVER_LICENCE for Ops review and attach any orphan UPLOADED driver docs.
   */
  private async attachDriverDocToReviewCaseIfCarrier(
    companyId: string,
    driverId: string,
    documentId: string,
  ) {
    if (
      !this.prisma.company?.findUnique ||
      !this.prisma.complianceCase?.findFirst ||
      !this.prisma.complianceDocument?.findMany
    ) {
      return;
    }
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        status: true,
        homeRegionId: true,
        type: true,
        legalName: true,
      },
    });
    if (!company || company.type !== CompanyType.CARRIER) return;

    let reviewCase = await this.prisma.complianceCase.findFirst({
      where: {
        companyId,
        caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
        status: {
          in: [
            ComplianceCaseStatus.OPEN,
            ComplianceCaseStatus.INFO_REQUESTED,
            ComplianceCaseStatus.ESCALATED,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!reviewCase) {
      reviewCase = await this.prisma.complianceCase.create({
        data: {
          companyId,
          caseType: ComplianceCaseType.CARRIER_DRIVER_LICENCE,
          status: ComplianceCaseStatus.OPEN,
          regionId: company.homeRegionId,
        },
      });
    } else if (reviewCase.status === ComplianceCaseStatus.INFO_REQUESTED) {
      reviewCase = await this.prisma.complianceCase.update({
        where: { id: reviewCase.id },
        data: {
          status: ComplianceCaseStatus.OPEN,
          decisionNote: null,
        },
      });
    }

    const orphanDriverDocs =
      (await this.prisma.complianceDocument.findMany({
        where: {
          companyId,
          driverId: { not: null },
          // Face / profile selfies are not Ops licence-review artefacts.
          docType: { not: ComplianceDocType.SELFIE },
          status: {
            in: [ComplianceDocStatus.UPLOADED, ComplianceDocStatus.UNDER_REVIEW],
          },
          OR: [{ caseId: null }, { id: documentId }, { driverId }],
        },
        select: { id: true },
      })) ?? [];
    const ids = [...new Set([documentId, ...orphanDriverDocs.map((d) => d.id)])];
    await this.prisma.complianceDocument.updateMany({
      where: { id: { in: ids } },
      data: {
        caseId: reviewCase.id,
        status: ComplianceDocStatus.UNDER_REVIEW,
      },
    });

    if (this.inbox) {
      void this.inbox.notifyComplianceCaseToOps({
        caseId: reviewCase.id,
        regionId: reviewCase.regionId ?? company.homeRegionId,
        type: NotificationType.DRIVER_LICENCE_REVIEW_OPENED,
        title: `Driver compliance review: ${company.legalName || 'Carrier'}`,
        body: 'Driver compliance document submitted for Ops review.',
      });
    }
  }

  async listDocuments(
    principal: AuthenticatedPrincipal,
    query: { companyId: string; driverId?: string },
  ) {
    this.ensureDatabase();
    await this.assertCompanyAccess(principal, query.companyId);

    let driverIdFilter: string | undefined = query.driverId;

    if (principal.kind === 'user' && principal.role === 'DRIVER') {
      const self = await this.prisma.driver.findUnique({
        where: { userId: principal.id },
        select: { id: true, companyId: true },
      });
      if (!self || self.companyId !== query.companyId) {
        throw new ForbiddenException('Driver not in company');
      }
      if (query.driverId && query.driverId !== self.id) {
        throw new ForbiddenException('Cannot list another driver document');
      }
      driverIdFilter = self.id;
    } else if (query.driverId) {
      const driver = await this.prisma.driver.findFirst({
        where: { id: query.driverId, companyId: query.companyId },
        select: { id: true },
      });
      if (!driver) {
        throw new BadRequestException('driverId must belong to companyId');
      }
    }

    const docs = await this.prisma.complianceDocument.findMany({
      where: {
        companyId: query.companyId,
        // Include UPLOADED / UNDER_REVIEW / APPROVED / REJECTED / EXPIRED — anything with bytes.
        status: { not: ComplianceDocStatus.UPLOAD_PENDING },
        ...(driverIdFilter ? { driverId: driverIdFilter } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });

    const vehicleIds = [
      ...new Set(docs.map((d) => d.vehicleId).filter((id): id is string => Boolean(id))),
    ];
    const driverIds = [
      ...new Set(docs.map((d) => d.driverId).filter((id): id is string => Boolean(id))),
    ];
    const unitIds = [
      ...new Set(docs.map((d) => d.vehicleUnitId).filter((id): id is string => Boolean(id))),
    ];
    const [vehicles, drivers, units] = await Promise.all([
      vehicleIds.length === 0
        ? Promise.resolve([] as Array<{ id: string; registration: string | null; label: string | null }>)
        : this.prisma.vehicle.findMany({
            where: { id: { in: vehicleIds }, companyId: query.companyId },
            select: { id: true, registration: true, label: true },
          }),
      driverIds.length === 0
        ? Promise.resolve(
            [] as Array<{
              id: string;
              user: { name: string | null; email: string };
            }>,
          )
        : this.prisma.driver.findMany({
            where: { id: { in: driverIds }, companyId: query.companyId },
            select: {
              id: true,
              user: { select: { name: true, email: true } },
            },
          }),
      unitIds.length === 0
        ? Promise.resolve(
            [] as Array<{ id: string; role: string; registration: string | null; label: string | null }>,
          )
        : this.prisma.vehicleUnit.findMany({
            where: { id: { in: unitIds } },
            select: { id: true, role: true, registration: true, label: true },
          }),
    ]);
    const vehicleById = new Map(vehicles.map((v) => [v.id, v]));
    const driverById = new Map(drivers.map((d) => [d.id, d]));
    const unitById = new Map(units.map((u) => [u.id, u]));

    return {
      items: docs.map((d) => {
        const vehicle = d.vehicleId ? vehicleById.get(d.vehicleId) : undefined;
        const unit = d.vehicleUnitId ? unitById.get(d.vehicleUnitId) : undefined;
        const driver = d.driverId ? driverById.get(d.driverId) : undefined;
        return this.mapDocumentMeta(d, {
          vehicleRegistration: unit?.registration ?? vehicle?.registration ?? null,
          vehicleLabel: vehicle?.label ?? null,
          vehicleUnitRole: unit?.role ?? null,
          driverName: driver?.user.name ?? null,
          driverEmail: driver?.user.email ?? null,
        });
      }),
    };
  }

  async getMetadata(principal: AuthenticatedPrincipal, documentId: string) {
    this.ensureDatabase();
    const doc = await this.prisma.complianceDocument.findUnique({
      where: { id: documentId },
    });
    if (!doc || !doc.companyId) {
      throw new NotFoundException('Document not found');
    }
    await this.assertDocReadAllowed(principal, doc);
    return this.mapDocumentMeta(doc);
  }

  /**
   * Stream stored file for Ops visual review (G0-2 / G0-15) or company member access.
   * Inline Content-Disposition so PDF/images open in the browser.
   */
  async getContent(
    principal: AuthenticatedPrincipal,
    documentId: string,
  ): Promise<{ stream: ReadStream; mimeType: string; filename: string; sizeBytes: number | null }> {
    this.ensureDatabase();
    const doc = await this.prisma.complianceDocument.findUnique({
      where: { id: documentId },
    });
    if (!doc || !doc.companyId || !doc.storageKey) {
      throw new NotFoundException('Document not found');
    }
    await this.assertDocReadAllowed(principal, doc);

    if (doc.status === ComplianceDocStatus.UPLOAD_PENDING) {
      throw new BadRequestException('Document has not been uploaded yet');
    }

    const fullPath = this.absolutePath(doc.storageKey);
    try {
      await access(fullPath);
    } catch {
      throw new NotFoundException('Document file missing from storage');
    }

    const mimeType = doc.mimeType && ALLOWED_MIME.has(doc.mimeType) ? doc.mimeType : 'application/octet-stream';
    const filename = doc.originalFilename?.trim() || `${doc.docType.toLowerCase()}.bin`;

    return {
      stream: createReadStream(fullPath),
      mimeType,
      filename,
      sizeBytes: doc.sizeBytes,
    };
  }

  ensureStorageDir() {
    const root = this.storageRoot();
    if (!existsSync(root)) {
      mkdirSync(root, { recursive: true });
      this.logger.log(`Created local document storage at ${root}`);
    }
  }

  async openExists(storageKey: string) {
    const full = this.absolutePath(storageKey);
    await access(full);
    return full;
  }
}
