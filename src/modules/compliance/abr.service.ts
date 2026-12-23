import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { AppEnv } from '../../config/env.validation';
import { PrismaService } from '../../prisma/prisma.service';
import {
  isGstRegisteredOnDate,
  isValidAbnChecksum,
  normalizeAbn,
  toIsoDateOnly,
} from '../../shared/abn.util';

export type AbrResultStatus =
  | 'ACTIVE'
  | 'CANCELLED'
  | 'NOT_FOUND'
  | 'INVALID_CHECKSUM'
  | 'GUID_ERROR'
  | 'UNAVAILABLE'
  | 'UNCONFIGURED';

export type AbrCheckTrigger =
  | 'ONBOARDING'
  | 'MONTHLY'
  | 'PRE_PAYOUT'
  | 'MANUAL'
  | 'TPAR_PRE_EXPORT';

export type AbrLookupResult = {
  configured: boolean;
  abn: string;
  checksumValid: boolean;
  resultStatus: AbrResultStatus;
  active: boolean | null;
  entityName: string | null;
  abnStatus: string | null;
  abnEffectiveFrom: string | null;
  gstRegistered: boolean | null;
  gstEffectiveFrom: string | null;
  gstEffectiveTo: string | null;
  entityType: string | null;
  state: string | null;
  postcode: string | null;
  message: string;
  raw?: unknown;
};

export type VerifyCompanyAbnResult = {
  lookup: AbrLookupResult;
  historyId: string | null;
  carrierDocMode: 'RCTI' | 'PAYMENT_STATEMENT' | null;
  gstStatusChanged: 'LOST_GST' | 'GAINED_GST' | null;
  abnCancelled: boolean;
  pendingAbnCheck: boolean;
};

const ABR_SOAP_ENDPOINT =
  'https://abr.business.gov.au/abrxmlsearch/AbrXmlSearch.asmx/SearchByABNv201408';

function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = xml.match(re);
  if (!match) return null;
  const cleaned = match[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
  return cleaned || null;
}

function extractXmlBlock(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = xml.match(re);
  return match ? match[1] : null;
}

function parseIsoDateOrNull(iso: string | null): Date | null {
  if (!iso) return null;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Official Australian Business Register (ABR) Web Services client — FREE Australian Gov API.
 * Implements SearchByABNv201408 (Spec §7), ABN mod-89 checksum, GST effective-date checks,
 * 3x retry on transient outages, and immutable AbrCheckHistory persistence.
 * https://abr.business.gov.au/Tools/WebServices
 */
@Injectable()
export class AbrService {
  private readonly logger = new Logger(AbrService.name);

  constructor(
    private readonly config: ConfigService<AppEnv, true>,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async lookupAbn(
    abn: string,
    options?: { onDate?: Date | string; retryDelayMs?: number },
  ): Promise<AbrLookupResult> {
    const cleaned = normalizeAbn(abn);
    const checksumValid = isValidAbnChecksum(cleaned);
    const guid = this.config.get('ABR_GUID', { infer: true });

    if (!guid) {
      return {
        configured: false,
        abn: cleaned,
        checksumValid,
        resultStatus: 'UNCONFIGURED',
        active: null,
        entityName: null,
        abnStatus: null,
        abnEffectiveFrom: null,
        gstRegistered: null,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: 'ABR_GUID not configured — Ops may verify ABN manually',
      };
    }

    if (!checksumValid) {
      return {
        configured: true,
        abn: cleaned,
        checksumValid: false,
        resultStatus: 'INVALID_CHECKSUM',
        active: false,
        entityName: null,
        abnStatus: 'Invalid',
        abnEffectiveFrom: null,
        gstRegistered: false,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: 'Invalid ABN format or checksum — please check the 11-digit number',
      };
    }

    const retryDelayMs =
      options?.retryDelayMs ?? (process.env.NODE_ENV === 'test' ? 0 : 400);
    const maxAttempts = 3;
    const url =
      `${ABR_SOAP_ENDPOINT}?searchString=${encodeURIComponent(cleaned)}` +
      `&includeHistoricalDetails=N&authenticationGuid=${encodeURIComponent(guid)}`;

    let lastError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(url);
        if (response && 'ok' in response && response.ok === false && response.status >= 500) {
          throw new Error(`ABR HTTP ${response.status}`);
        }
        const text = await response.text();
        return this.parseAbrResponse(cleaned, text, options?.onDate);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts && retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        }
      }
    }

    this.logger.warn(
      `ABR lookup failed for ${cleaned} after ${maxAttempts} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
    return {
      configured: true,
      abn: cleaned,
      checksumValid: true,
      resultStatus: 'UNAVAILABLE',
      active: null,
      entityName: null,
      abnStatus: null,
      abnEffectiveFrom: null,
      gstRegistered: null,
      gstEffectiveFrom: null,
      gstEffectiveTo: null,
      entityType: null,
      state: null,
      postcode: null,
      message: 'ABR lookup failed — verify manually',
    };
  }

  private parseAbrResponse(
    cleanedAbn: string,
    bodyText: string,
    onDate?: Date | string,
  ): AbrLookupResult {
    const trimmed = bodyText.trim();
    // Backward-compatible JSONP / JSON parsing (supports legacy mocks & abr.business.gov.au/json)
    if (trimmed.startsWith('callback(') || trimmed.startsWith('{')) {
      return this.parseJsonpResponse(cleanedAbn, trimmed, onDate);
    }
    return this.parseSoapXmlResponse(cleanedAbn, trimmed, onDate);
  }

  private parseJsonpResponse(
    cleanedAbn: string,
    text: string,
    onDate?: Date | string,
  ): AbrLookupResult {
    const jsonText = text.replace(/^callback\(/, '').replace(/\);?\s*$/, '');
    const data = JSON.parse(jsonText) as {
      Abn?: string;
      EntityName?: string;
      AbnStatus?: string;
      AbnStatusEffectiveFrom?: string;
      Gst?: string | null;
      EntityTypeName?: string;
      AddressState?: string;
      AddressPostcode?: string;
      Message?: string;
    };

    const msgLower = (data.Message ?? '').toLowerCase();
    if (msgLower.includes('guid')) {
      this.logger.error(`ABR GUID error detected: ${data.Message}`);
      return {
        configured: true,
        abn: cleanedAbn,
        checksumValid: true,
        resultStatus: 'GUID_ERROR',
        active: null,
        entityName: null,
        abnStatus: null,
        abnEffectiveFrom: null,
        gstRegistered: null,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: 'Verification temporarily unavailable',
        raw: data,
      };
    }

    if (msgLower.includes('not found') || msgLower.includes('no record')) {
      return {
        configured: true,
        abn: cleanedAbn,
        checksumValid: true,
        resultStatus: 'NOT_FOUND',
        active: false,
        entityName: null,
        abnStatus: 'NotFound',
        abnEffectiveFrom: null,
        gstRegistered: false,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: 'ABN not found — please check the number',
        raw: data,
      };
    }

    const status = data.AbnStatus ?? null;
    const active = status ? status.toLowerCase() === 'active' : null;
    const gstEffectiveFrom = toIsoDateOnly(data.Gst ?? null);
    const gstRegistered = gstEffectiveFrom
      ? isGstRegisteredOnDate({ gstEffectiveFrom, gstEffectiveTo: null, onDate })
      : active === true
        ? false
        : null;

    const resultStatus: AbrResultStatus =
      active === true ? 'ACTIVE' : active === false ? 'CANCELLED' : 'UNAVAILABLE';

    return {
      configured: true,
      abn: cleanedAbn,
      checksumValid: true,
      resultStatus,
      active,
      entityName: data.EntityName ?? null,
      abnStatus: status,
      abnEffectiveFrom: toIsoDateOnly(data.AbnStatusEffectiveFrom ?? null),
      gstRegistered,
      gstEffectiveFrom,
      gstEffectiveTo: null,
      entityType: data.EntityTypeName ?? null,
      state: data.AddressState ?? null,
      postcode: data.AddressPostcode ?? null,
      message:
        data.Message ?? (active ? 'ABN appears active (assist only)' : 'See AbnStatus'),
      raw: data,
    };
  }

  private parseSoapXmlResponse(
    cleanedAbn: string,
    xml: string,
    onDate?: Date | string,
  ): AbrLookupResult {
    const exceptionDesc = extractXmlTag(xml, 'exceptionDescription');
    if (exceptionDesc) {
      const lower = exceptionDesc.toLowerCase();
      if (lower.includes('guid')) {
        this.logger.error(`ABR GUID error: ${exceptionDesc}`);
        return {
          configured: true,
          abn: cleanedAbn,
          checksumValid: true,
          resultStatus: 'GUID_ERROR',
          active: null,
          entityName: null,
          abnStatus: null,
          abnEffectiveFrom: null,
          gstRegistered: null,
          gstEffectiveFrom: null,
          gstEffectiveTo: null,
          entityType: null,
          state: null,
          postcode: null,
          message: 'Verification temporarily unavailable',
          raw: { xml },
        };
      }
      return {
        configured: true,
        abn: cleanedAbn,
        checksumValid: true,
        resultStatus: 'NOT_FOUND',
        active: false,
        entityName: null,
        abnStatus: 'NotFound',
        abnEffectiveFrom: null,
        gstRegistered: false,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: exceptionDesc,
        raw: { xml },
      };
    }

    const statusBlock = extractXmlBlock(xml, 'entityStatus');
    const abnStatus = statusBlock ? extractXmlTag(statusBlock, 'entityStatusCode') : null;
    const abnEffectiveFrom = statusBlock
      ? toIsoDateOnly(extractXmlTag(statusBlock, 'effectiveFrom'))
      : null;

    const mainNameBlock = extractXmlBlock(xml, 'mainName');
    const legalNameBlock = extractXmlBlock(xml, 'legalName');
    const orgName = mainNameBlock
      ? extractXmlTag(mainNameBlock, 'organisationName')
      : null;
    const individualName = legalNameBlock
      ? [
          extractXmlTag(legalNameBlock, 'givenName'),
          extractXmlTag(legalNameBlock, 'otherGivenName'),
          extractXmlTag(legalNameBlock, 'familyName'),
        ]
          .filter(Boolean)
          .join(' ') || null
      : null;
    const entityName = orgName ?? individualName;

    const gstBlock = extractXmlBlock(xml, 'goodsAndServicesTax');
    const gstEffectiveFrom = gstBlock
      ? toIsoDateOnly(extractXmlTag(gstBlock, 'effectiveFrom'))
      : null;
    const gstEffectiveTo = gstBlock
      ? toIsoDateOnly(extractXmlTag(gstBlock, 'effectiveTo'))
      : null;

    const entityTypeBlock = extractXmlBlock(xml, 'entityType');
    const entityType = entityTypeBlock
      ? extractXmlTag(entityTypeBlock, 'entityDescription')
      : null;

    const addressBlock = extractXmlBlock(xml, 'mainBusinessPhysicalAddress');
    const state = addressBlock ? extractXmlTag(addressBlock, 'stateCode') : null;
    const postcode = addressBlock ? extractXmlTag(addressBlock, 'postcode') : null;

    if (!abnStatus && !entityName) {
      return {
        configured: true,
        abn: cleanedAbn,
        checksumValid: true,
        resultStatus: 'NOT_FOUND',
        active: false,
        entityName: null,
        abnStatus: 'NotFound',
        abnEffectiveFrom: null,
        gstRegistered: false,
        gstEffectiveFrom: null,
        gstEffectiveTo: null,
        entityType: null,
        state: null,
        postcode: null,
        message: 'ABN not found — please check the number',
        raw: { xml },
      };
    }

    const active = abnStatus ? abnStatus.toLowerCase() === 'active' : null;
    const gstRegistered = isGstRegisteredOnDate({
      gstEffectiveFrom,
      gstEffectiveTo,
      onDate,
    });
    const resultStatus: AbrResultStatus =
      active === true ? 'ACTIVE' : active === false ? 'CANCELLED' : 'UNAVAILABLE';

    return {
      configured: true,
      abn: cleanedAbn,
      checksumValid: true,
      resultStatus,
      active,
      entityName,
      abnStatus,
      abnEffectiveFrom,
      gstRegistered,
      gstEffectiveFrom,
      gstEffectiveTo,
      entityType,
      state,
      postcode,
      message:
        active === true
          ? gstRegistered
            ? 'ABN active and GST registered'
            : 'ABN active (not registered for GST)'
          : 'ABN is not active (cancelled)',
      raw: { xml },
    };
  }

  /**
   * Spec §6 & §7.6: Run ABR check for a company, persist immutable AbrCheckHistory,
   * update Company GST dates / document mode, and surface GST loss or ABN cancellation.
   */
  async verifyAndRecordCompanyAbn(params: {
    companyId: string;
    abn: string;
    trigger: AbrCheckTrigger;
    onDate?: Date | string;
    retryDelayMs?: number;
  }): Promise<VerifyCompanyAbnResult> {
    const lookup = await this.lookupAbn(params.abn, {
      onDate: params.onDate,
      retryDelayMs: params.retryDelayMs,
    });

    if (!this.prisma?.isConnected()) {
      return {
        lookup,
        historyId: null,
        carrierDocMode:
          lookup.active === true
            ? lookup.gstRegistered
              ? 'RCTI'
              : 'PAYMENT_STATEMENT'
            : null,
        gstStatusChanged: null,
        abnCancelled: lookup.resultStatus === 'CANCELLED',
        pendingAbnCheck: lookup.resultStatus === 'UNAVAILABLE',
      };
    }

    const existing = await this.prisma.company.findUnique({
      where: { id: params.companyId },
      select: { id: true, gstRegistered: true, carrierDocMode: true },
    });

    const history = await this.prisma.abrCheckHistory.create({
      data: {
        companyId: existing ? existing.id : null,
        abn: lookup.abn,
        trigger: params.trigger,
        resultStatus: lookup.resultStatus,
        abnActive: lookup.active,
        legalName: lookup.entityName,
        entityType: lookup.entityType,
        state: lookup.state,
        postcode: lookup.postcode,
        gstRegistered: lookup.gstRegistered,
        gstEffectiveFrom: parseIsoDateOrNull(lookup.gstEffectiveFrom),
        gstEffectiveTo: parseIsoDateOrNull(lookup.gstEffectiveTo),
        rawResponse:
          lookup.raw !== undefined
            ? (lookup.raw as Prisma.InputJsonValue)
            : Prisma.JsonNull,
        errorMessage:
          lookup.resultStatus === 'ACTIVE' ? null : lookup.message,
      },
    });

    let carrierDocMode: 'RCTI' | 'PAYMENT_STATEMENT' | null = null;
    let gstStatusChanged: 'LOST_GST' | 'GAINED_GST' | null = null;
    const abnCancelled = lookup.resultStatus === 'CANCELLED';
    const pendingAbnCheck = lookup.resultStatus === 'UNAVAILABLE';

    if (existing) {
      if (lookup.resultStatus === 'ACTIVE') {
        const nextGst = Boolean(lookup.gstRegistered);
        carrierDocMode = nextGst ? 'RCTI' : 'PAYMENT_STATEMENT';
        if (existing.gstRegistered && !nextGst) {
          gstStatusChanged = 'LOST_GST';
        } else if (!existing.gstRegistered && nextGst) {
          gstStatusChanged = 'GAINED_GST';
        }

        await this.prisma.company.update({
          where: { id: existing.id },
          data: {
            abrStatus: 'VERIFIED',
            abrLastCheckedAt: new Date(),
            gstRegistered: nextGst,
            gstEffectiveFrom: parseIsoDateOrNull(lookup.gstEffectiveFrom),
            gstEffectiveTo: parseIsoDateOrNull(lookup.gstEffectiveTo),
            abrEntityType: lookup.entityType,
            abrState: lookup.state,
            abrPostcode: lookup.postcode,
            carrierDocMode,
          },
        });
      } else if (abnCancelled) {
        await this.prisma.company.update({
          where: { id: existing.id },
          data: {
            abrStatus: 'CANCELLED',
            abrLastCheckedAt: new Date(),
            gstRegistered: false,
            carrierDocMode: 'PAYMENT_STATEMENT',
          },
        });
      } else if (pendingAbnCheck) {
        // Spec §7.5 / Acceptance Test #8: Never lose existing carrier data on ABR outage.
        await this.prisma.company.update({
          where: { id: existing.id },
          data: {
            abrStatus: 'PENDING_ABN_CHECK',
          },
        });
      }
    }

    return {
      lookup,
      historyId: history.id,
      carrierDocMode,
      gstStatusChanged,
      abnCancelled,
      pendingAbnCheck,
    };
  }

  /**
   * Audited fallback when ABR_GUID is not configured or abr.business.gov.au is unavailable:
   * allows Super Admin / State Master to record the result of a manual ABR lookup while
   * enforcing ABN checksum validation, updating Company tax fields, and persisting an
   * immutable AbrCheckHistory record.
   */
  async recordManualCompanyAbnVerification(params: {
    companyId: string;
    abn: string;
    abnActive: boolean;
    gstRegistered: boolean;
    gstEffectiveFrom?: string | null;
    note: string;
    verifiedByAdminId: string;
  }): Promise<VerifyCompanyAbnResult & { manual: true }> {
    const cleaned = normalizeAbn(params.abn);
    if (!isValidAbnChecksum(cleaned)) {
      throw new BadRequestException(
        'Invalid ABN format or checksum — please check the 11-digit number',
      );
    }

    const effectiveGst = params.abnActive ? Boolean(params.gstRegistered) : false;
    const carrierDocMode: 'RCTI' | 'PAYMENT_STATEMENT' =
      params.abnActive && effectiveGst ? 'RCTI' : 'PAYMENT_STATEMENT';
    const resultStatus: AbrResultStatus = params.abnActive ? 'ACTIVE' : 'CANCELLED';
    const parsedGstFrom = effectiveGst
      ? parseIsoDateOrNull(params.gstEffectiveFrom ?? null)
      : null;

    const lookup: AbrLookupResult = {
      configured: Boolean(this.config.get('ABR_GUID', { infer: true })),
      abn: cleaned,
      checksumValid: true,
      resultStatus,
      active: params.abnActive,
      entityName: null,
      abnStatus: params.abnActive ? 'Active' : 'Cancelled',
      abnEffectiveFrom: null,
      gstRegistered: effectiveGst,
      gstEffectiveFrom: effectiveGst ? (params.gstEffectiveFrom ?? null) : null,
      gstEffectiveTo: null,
      entityType: null,
      state: null,
      postcode: null,
      message: params.abnActive
        ? effectiveGst
          ? 'Manually verified: ABN active and GST registered'
          : 'Manually verified: ABN active (not registered for GST)'
        : 'Manually verified: ABN cancelled / inactive',
    };

    if (!this.prisma?.isConnected()) {
      return {
        lookup,
        historyId: null,
        carrierDocMode,
        gstStatusChanged: null,
        abnCancelled: !params.abnActive,
        pendingAbnCheck: false,
        manual: true,
      };
    }

    const existing = await this.prisma.company.findUnique({
      where: { id: params.companyId },
      select: { id: true, legalName: true, gstRegistered: true, carrierDocMode: true },
    });

    let gstStatusChanged: 'LOST_GST' | 'GAINED_GST' | null = null;
    if (existing) {
      if (existing.gstRegistered && !effectiveGst) {
        gstStatusChanged = 'LOST_GST';
      } else if (!existing.gstRegistered && effectiveGst) {
        gstStatusChanged = 'GAINED_GST';
      }
    }

    const history = await this.prisma.abrCheckHistory.create({
      data: {
        companyId: existing ? existing.id : null,
        abn: cleaned,
        trigger: 'MANUAL',
        resultStatus,
        abnActive: params.abnActive,
        legalName: existing?.legalName ?? null,
        gstRegistered: effectiveGst,
        gstEffectiveFrom: parsedGstFrom,
        gstEffectiveTo: null,
        rawResponse: {
          manualVerification: true,
          verifiedByAdminId: params.verifiedByAdminId,
          note: params.note,
        } as Prisma.InputJsonValue,
        errorMessage: params.abnActive ? null : params.note,
      },
    });

    if (existing) {
      await this.prisma.company.update({
        where: { id: existing.id },
        data: {
          abn: cleaned,
          abrStatus: params.abnActive ? 'VERIFIED' : 'CANCELLED',
          abrLastCheckedAt: new Date(),
          gstRegistered: effectiveGst,
          gstEffectiveFrom: parsedGstFrom,
          gstEffectiveTo: null,
          carrierDocMode,
        },
      });
    }

    return {
      lookup: { ...lookup, entityName: existing?.legalName ?? null },
      historyId: history.id,
      carrierDocMode,
      gstStatusChanged,
      abnCancelled: !params.abnActive,
      pendingAbnCheck: false,
      manual: true,
    };
  }
}
