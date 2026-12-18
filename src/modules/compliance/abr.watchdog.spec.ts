import { AbrWatchdog } from './abr.watchdog';

describe('AbrWatchdog (Spec §6, §7.5 — Monthly check & PENDING_ABN_CHECK retry)', () => {
  it('no-ops cleanly when ABR_GUID is not configured', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: { findMany: jest.fn() },
    };
    const abr = { verifyAndRecordCompanyAbn: jest.fn() };
    const config = { get: jest.fn().mockReturnValue(undefined) };

    const watchdog = new AbrWatchdog(prisma as never, abr as never, config as never);
    const res = await watchdog.runPass();
    expect(res).toEqual({ checked: 0, gstLost: 0, cancelled: 0, pendingRetry: 0 });
    expect(prisma.company.findMany).not.toHaveBeenCalled();
  });

  it('ends RCTI agreement on GST loss and audits cancelled ABN', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'c-1', abn: '51824753556', legalName: 'Lost GST Co' },
          { id: 'c-2', abn: '48626269387', legalName: 'Cancelled ABN Co' },
        ]),
        update: jest.fn().mockResolvedValue({}),
      },
      rctiAgreementAcceptance: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const abr = {
      verifyAndRecordCompanyAbn: jest
        .fn()
        .mockResolvedValueOnce({
          gstStatusChanged: 'LOST_GST',
          abnCancelled: false,
          pendingAbnCheck: false,
        })
        .mockResolvedValueOnce({
          gstStatusChanged: null,
          abnCancelled: true,
          pendingAbnCheck: false,
        }),
    };
    const config = { get: jest.fn().mockReturnValue('guid-123') };
    const audit = { recordPlatform: jest.fn().mockResolvedValue(undefined) };

    const watchdog = new AbrWatchdog(
      prisma as never,
      abr as never,
      config as never,
      audit as never,
    );
    const res = await watchdog.runPass();

    expect(res).toEqual({ checked: 2, gstLost: 1, cancelled: 1, pendingRetry: 0 });
    expect(prisma.rctiAgreementAcceptance.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: 'c-1', endedAt: null },
        data: expect.objectContaining({ endedReason: 'GST_REGISTRATION_ENDED' }),
      }),
    );
    expect(audit.recordPlatform).toHaveBeenCalledTimes(2);
  });
});
