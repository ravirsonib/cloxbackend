import { NotFoundException } from '@nestjs/common';
import { AdminService } from './admin.service';
import { AuditAction } from '../../shared/types';

describe('AdminService.revealJobCarrier (Spec §8 / Acceptance Test #13)', () => {
  const makeService = (jobRecord: unknown) => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      job: {
        findUnique: jest.fn().mockResolvedValue(jobRecord),
      },
    };
    const audit = {
      recordPlatform: jest.fn().mockResolvedValue(undefined),
    };
    const service = new (AdminService as unknown as new (
      prisma: unknown,
      audit: unknown,
    ) => AdminService)(prisma, audit);
    return { service, prisma, audit };
  };

  it('reveals carrier identity and records who, when, why, and which job in audit log', async () => {
    const { service, audit } = makeService({
      id: 'job-1',
      title: 'Melbourne to Geelong pallets',
      assignment: {
        id: 'assign-1',
        carrierCompany: {
          id: 'carrier-1',
          legalName: 'Acme Freight Pty Ltd',
          tradingName: 'Acme Haulage',
          abn: '51824753556',
          email: 'ops@acme.com.au',
          phone: '+61400111222',
          invoiceAddressLine1: '10 Depot Rd',
          invoiceSuburb: 'Dandenong',
          invoiceState: 'VIC',
          invoicePostcode: '3175',
        },
      },
    });

    const result = await service.revealJobCarrier(
      'job-1',
      'Cargo damage insurance claim #CLM-404',
      { id: 'admin-99', email: 'ops@clox.com.au', role: 'SUPER_ADMIN' },
    );

    expect(result.jobId).toBe('job-1');
    expect(result.reason).toBe('Cargo damage insurance claim #CLM-404');
    expect(result.revealedAt).toBeTruthy();
    expect(result.carrier).toEqual({
      id: 'carrier-1',
      legalName: 'Acme Freight Pty Ltd',
      tradingName: 'Acme Haulage',
      abn: '51824753556',
      email: 'ops@acme.com.au',
      phone: '+61400111222',
      address: '10 Depot Rd, Dandenong VIC 3175',
    });

    expect(audit.recordPlatform).toHaveBeenCalledTimes(1);
    expect(audit.recordPlatform).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.CARRIER_IDENTITY_REVEALED,
        actorAdminId: 'admin-99',
        entityType: 'Job',
        entityId: 'job-1',
        metadata: expect.objectContaining({
          jobId: 'job-1',
          carrierCompanyId: 'carrier-1',
          carrierAbn: '51824753556',
          reason: 'Cargo damage insurance claim #CLM-404',
          actorEmail: 'ops@clox.com.au',
          actorRole: 'SUPER_ADMIN',
          revealedAt: result.revealedAt,
        }),
      }),
    );
  });

  it('throws NotFoundException when job does not exist', async () => {
    const { service } = makeService(null);
    await expect(
      service.revealJobCarrier('missing-job', 'Dispute review', { id: 'admin-1' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('throws NotFoundException when job has no assigned carrier', async () => {
    const { service } = makeService({ id: 'job-2', title: 'Draft', assignment: null });
    await expect(
      service.revealJobCarrier('job-2', 'Dispute review', { id: 'admin-1' }),
    ).rejects.toThrow(NotFoundException);
  });
});
