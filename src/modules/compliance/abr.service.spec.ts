import { AbrService } from './abr.service';

const SOAP_ACTIVE_GST = `<?xml version="1.0" encoding="utf-8"?>
<ABRPayloadSearchResults>
  <response>
    <businessEntity201408>
      <ABN><identifierValue>51824753556</identifierValue></ABN>
      <entityStatus>
        <entityStatusCode>Active</entityStatusCode>
        <effectiveFrom>2018-07-01</effectiveFrom>
      </entityStatus>
      <entityType>
        <entityDescription>Australian Private Company</entityDescription>
      </entityType>
      <goodsAndServicesTax>
        <effectiveFrom>2019-01-01</effectiveFrom>
        <effectiveTo>0001-01-01</effectiveTo>
      </goodsAndServicesTax>
      <mainName>
        <organisationName>ACME FREIGHT PTY LTD</organisationName>
      </mainName>
      <mainBusinessPhysicalAddress>
        <stateCode>VIC</stateCode>
        <postcode>3175</postcode>
      </mainBusinessPhysicalAddress>
    </businessEntity201408>
  </response>
</ABRPayloadSearchResults>`;

const SOAP_ACTIVE_NO_GST = `<?xml version="1.0" encoding="utf-8"?>
<ABRPayloadSearchResults>
  <response>
    <businessEntity201408>
      <ABN><identifierValue>51824753556</identifierValue></ABN>
      <entityStatus>
        <entityStatusCode>Active</entityStatusCode>
        <effectiveFrom>2020-01-01</effectiveFrom>
      </entityStatus>
      <entityType>
        <entityDescription>Individual/Sole Trader</entityDescription>
      </entityType>
      <legalName>
        <givenName>JANE</givenName>
        <familyName>DOE</familyName>
      </legalName>
      <mainBusinessPhysicalAddress>
        <stateCode>VIC</stateCode>
        <postcode>3000</postcode>
      </mainBusinessPhysicalAddress>
    </businessEntity201408>
  </response>
</ABRPayloadSearchResults>`;

const SOAP_CANCELLED = `<?xml version="1.0" encoding="utf-8"?>
<ABRPayloadSearchResults>
  <response>
    <businessEntity201408>
      <entityStatus>
        <entityStatusCode>Cancelled</entityStatusCode>
        <effectiveFrom>2024-06-30</effectiveFrom>
      </entityStatus>
      <mainName>
        <organisationName>OLD HAULAGE PTY LTD</organisationName>
      </mainName>
    </businessEntity201408>
  </response>
</ABRPayloadSearchResults>`;

const SOAP_GUID_ERROR = `<?xml version="1.0" encoding="utf-8"?>
<ABRPayloadSearchResults>
  <response>
    <exception>
      <exceptionDescription>The GUID entered is not recognised as a Registered Party</exceptionDescription>
    </exception>
  </response>
</ABRPayloadSearchResults>`;

describe('AbrService (Spec §7)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns configured false when ABR_GUID missing', async () => {
    const service = new AbrService({ get: () => undefined } as never);
    await expect(service.lookupAbn('51 824 753 556')).resolves.toMatchObject({
      configured: false,
      abn: '51824753556',
      checksumValid: true,
      resultStatus: 'UNCONFIGURED',
      active: null,
      message: expect.stringContaining('ABR_GUID not configured'),
    });
  });

  it('blocks invalid ABN checksum before calling ABR (Acceptance Test #7)', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('12 345 678 901');
    expect(result).toMatchObject({
      configured: true,
      checksumValid: false,
      resultStatus: 'INVALID_CHECKSUM',
      active: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses SearchByABNv201408 SOAP XML for active GST-registered company', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => SOAP_ACTIVE_GST,
    } as Response);

    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('51 824 753 556', {
      onDate: '2026-12-17',
    });
    expect(result).toMatchObject({
      configured: true,
      abn: '51824753556',
      checksumValid: true,
      resultStatus: 'ACTIVE',
      active: true,
      entityName: 'ACME FREIGHT PTY LTD',
      abnStatus: 'Active',
      abnEffectiveFrom: '2018-07-01',
      gstRegistered: true,
      gstEffectiveFrom: '2019-01-01',
      gstEffectiveTo: null,
      entityType: 'Australian Private Company',
      state: 'VIC',
      postcode: '3175',
    });
  });

  it('parses SearchByABNv201408 SOAP XML for active non-GST sole trader', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => SOAP_ACTIVE_NO_GST,
    } as Response);

    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('51824753556');
    expect(result).toMatchObject({
      resultStatus: 'ACTIVE',
      active: true,
      entityName: 'JANE DOE',
      gstRegistered: false,
      entityType: 'Individual/Sole Trader',
      state: 'VIC',
      postcode: '3000',
    });
  });

  it('handles cancelled ABN in SOAP XML (Acceptance Test #7)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => SOAP_CANCELLED,
    } as Response);

    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('51824753556');
    expect(result).toMatchObject({
      resultStatus: 'CANCELLED',
      active: false,
      abnStatus: 'Cancelled',
    });
  });

  it('handles wrong/unregistered GUID error (Spec §7.5 & §7.7)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => SOAP_GUID_ERROR,
    } as Response);

    const service = new AbrService({ get: () => 'bad-guid' } as never);
    const result = await service.lookupAbn('51824753556');
    expect(result).toMatchObject({
      resultStatus: 'GUID_ERROR',
      active: null,
      message: 'Verification temporarily unavailable',
    });
  });

  it('retries 3 times on ABR outage and returns UNAVAILABLE (Acceptance Test #8)', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network timeout'));
    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('51824753556', { retryDelayMs: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      configured: true,
      resultStatus: 'UNAVAILABLE',
      active: null,
      message: 'ABR lookup failed — verify manually',
    });
  });

  it('still parses legacy JSONP callback responses for backward compatibility', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        'callback({"Abn":"51824753556","EntityName":"Test Co","AbnStatus":"Active","Message":"ok"});',
    } as Response);

    const service = new AbrService({ get: () => 'guid-1' } as never);
    const result = await service.lookupAbn('51824753556');
    expect(result).toMatchObject({
      configured: true,
      abn: '51824753556',
      active: true,
      entityName: 'Test Co',
      abnStatus: 'Active',
    });
  });

  it('verifyAndRecordCompanyAbn switches carrier to PAYMENT_STATEMENT when GST is lost (Acceptance Test #5)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => SOAP_ACTIVE_NO_GST,
    } as Response);

    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'co-1',
          gstRegistered: true,
          carrierDocMode: 'RCTI',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      abrCheckHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-1' }),
      },
    };

    const service = new AbrService({ get: () => 'guid-1' } as never, prisma as never);
    const res = await service.verifyAndRecordCompanyAbn({
      companyId: 'co-1',
      abn: '51824753556',
      trigger: 'MONTHLY',
    });

    expect(res.historyId).toBe('hist-1');
    expect(res.carrierDocMode).toBe('PAYMENT_STATEMENT');
    expect(res.gstStatusChanged).toBe('LOST_GST');
    expect(prisma.abrCheckHistory.create).toHaveBeenCalledTimes(1);
    expect(prisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'co-1' },
        data: expect.objectContaining({
          abrStatus: 'VERIFIED',
          gstRegistered: false,
          carrierDocMode: 'PAYMENT_STATEMENT',
        }),
      }),
    );
  });

  it('verifyAndRecordCompanyAbn sets PENDING_ABN_CHECK on ABR outage without losing carrier data (Acceptance Test #8)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('503'));

    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'co-2',
          gstRegistered: true,
          carrierDocMode: 'RCTI',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      abrCheckHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-2' }),
      },
    };

    const service = new AbrService({ get: () => 'guid-1' } as never, prisma as never);
    const res = await service.verifyAndRecordCompanyAbn({
      companyId: 'co-2',
      abn: '51824753556',
      trigger: 'ONBOARDING',
      retryDelayMs: 0,
    });

    expect(res.pendingAbnCheck).toBe(true);
    expect(prisma.company.update).toHaveBeenCalledWith({
      where: { id: 'co-2' },
      data: { abrStatus: 'PENDING_ABN_CHECK' },
    });
  });

  it('recordManualCompanyAbnVerification persists GST-registered carrier as VERIFIED + RCTI', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'co-manual-1',
          legalName: 'Southern Cross Haulage Pty Ltd',
          gstRegistered: false,
          carrierDocMode: 'PAYMENT_STATEMENT',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      abrCheckHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-manual-1' }),
      },
    };

    const service = new AbrService({ get: () => undefined } as never, prisma as never);
    const res = await service.recordManualCompanyAbnVerification({
      companyId: 'co-manual-1',
      abn: '51 824 753 556',
      abnActive: true,
      gstRegistered: true,
      gstEffectiveFrom: '2021-07-01',
      note: 'Checked on abr.business.gov.au — Active & GST registered',
      verifiedByAdminId: 'adm-1',
    });

    expect(res.manual).toBe(true);
    expect(res.historyId).toBe('hist-manual-1');
    expect(res.carrierDocMode).toBe('RCTI');
    expect(res.gstStatusChanged).toBe('GAINED_GST');
    expect(res.abnCancelled).toBe(false);
    expect(prisma.abrCheckHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          companyId: 'co-manual-1',
          abn: '51824753556',
          trigger: 'MANUAL',
          resultStatus: 'ACTIVE',
          abnActive: true,
          gstRegistered: true,
        }),
      }),
    );
    expect(prisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'co-manual-1' },
        data: expect.objectContaining({
          abn: '51824753556',
          abrStatus: 'VERIFIED',
          gstRegistered: true,
          carrierDocMode: 'RCTI',
        }),
      }),
    );
  });

  it('recordManualCompanyAbnVerification forces GST=false and CANCELLED when abnActive is false', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'co-manual-2',
          legalName: 'Cancelled Carrier Pty Ltd',
          gstRegistered: true,
          carrierDocMode: 'RCTI',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      abrCheckHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-manual-2' }),
      },
    };

    const service = new AbrService({ get: () => undefined } as never, prisma as never);
    const res = await service.recordManualCompanyAbnVerification({
      companyId: 'co-manual-2',
      abn: '51824753556',
      abnActive: false,
      gstRegistered: true, // must be forced false because ABN is cancelled
      note: 'Cancelled on ABR as of 2026-06-30',
      verifiedByAdminId: 'adm-1',
    });

    expect(res.abnCancelled).toBe(true);
    expect(res.carrierDocMode).toBe('PAYMENT_STATEMENT');
    expect(res.gstStatusChanged).toBe('LOST_GST');
    expect(res.lookup.gstRegistered).toBe(false);
    expect(prisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          abrStatus: 'CANCELLED',
          gstRegistered: false,
          carrierDocMode: 'PAYMENT_STATEMENT',
        }),
      }),
    );
  });

  it('recordManualCompanyAbnVerification rejects invalid ABN checksum before touching DB', async () => {
    const prisma = {
      isConnected: jest.fn().mockReturnValue(true),
      company: { findUnique: jest.fn(), update: jest.fn() },
      abrCheckHistory: { create: jest.fn() },
    };

    const service = new AbrService({ get: () => undefined } as never, prisma as never);
    await expect(
      service.recordManualCompanyAbnVerification({
        companyId: 'co-manual-3',
        abn: '12345678901',
        abnActive: true,
        gstRegistered: true,
        note: 'Attempt with invalid checksum',
        verifiedByAdminId: 'adm-1',
      }),
    ).rejects.toThrow(/Invalid ABN/i);
    expect(prisma.company.update).not.toHaveBeenCalled();
    expect(prisma.abrCheckHistory.create).not.toHaveBeenCalled();
  });
});
