import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import {
  AdminRole,
  AppRole,
  financeQuerySchema,
  type FinanceQuery,
} from '../../shared/types';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  JwtAuthGuard,
  type AuthenticatedPrincipal,
} from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { StepUpGuard } from '../../common/guards/step-up.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import {
  AtoReportingService,
  getAuFinancialYearRange,
  getAuQuarterRange,
  getMonthRange,
  getSerrHalfYearRange,
} from './ato-reporting.service';
import { FinanceService } from './finance.service';
import { FinancialDocumentsService } from './financial-documents.service';
import {
  RunDisbursementInput,
  SettlementCyclesService,
} from './settlement-cycles.service';
import { ReconciliationService } from './reconciliation.service';

const listCyclesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const runDisbursementSchema = z
  .object({
    cycleId: z.string().uuid().optional(),
    dryRun: z.boolean().optional(),
    notes: z.string().max(1000).optional(),
  })
  .optional()
  .default({});

const publishRctiTemplateSchema = z.object({
  title: z.string().trim().min(3).max(200).optional(),
  bodyText: z.string().trim().min(50).max(50_000),
  isMandatory: z.boolean().optional(),
});

const acceptRctiSchema = z.object({
  timezone: z.string().trim().max(80).optional(),
});

const issueAdjustmentSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  deltaSenderExGstCents: z.number().int(),
  deltaCarrierExGstCents: z.number().int(),
});

const lodgeTparSchema = z.object({
  runId: z.string().uuid(),
  receiptId: z.string().trim().min(2).max(120),
});

@ApiTags('settlements')
@Controller('settlements')
export class SettlementsController {
  constructor(
    private readonly financeService?: FinanceService,
    private readonly cyclesService?: SettlementCyclesService,
    private readonly reconcileService?: ReconciliationService,
    private readonly financialDocs?: FinancialDocumentsService,
    private readonly atoReporting?: AtoReportingService,
  ) {}

  @Get('_status')
  @ApiOperation({ summary: 'Settlements module status' })
  status() {
    return {
      module: 'settlements',
      status: 'production',
      milestone: 'M12',
      implemented: true,
    };
  }

  @Get('finance/super')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Super Admin global financial overview: GMV, Platform profit, Carrier payouts, Partner commissions, Surcharges & Regional breakdown',
  })
  getSuperFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    return this.financeService.getSuperFinanceOverview(principal, query);
  }

  @Get('finance/partner')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN, AdminRole.STATE_MASTER, AdminRole.LOCAL_BDE)
  @ApiOperation({
    summary:
      'Partner Admin (State Master / Local BDE) scoped revenue and commission overview',
  })
  getPartnerFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    return this.financeService.getPartnerFinance(principal, query);
  }

  @Get('finance/carrier')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY, AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Carrier earnings, 7-day clearing pipeline, and Stripe payout history',
  })
  getCarrierFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    return this.financeService.getCarrierFinance(principal, query);
  }

  @Get('finance/sender')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER, AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Sender freight spending, surcharges incurred, and job-by-job spend history',
  })
  getSenderFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    return this.financeService.getSenderFinance(principal, query);
  }

  @Get('finance/super/export')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({
    summary: 'Export Super Admin period-filtered finance ledger as CSV (AUD cents)',
  })
  async exportSuperFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    const { csv, filename } = await this.financeService.exportSuperFinanceCsv(
      principal,
      query,
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return csv;
  }

  @Get('finance/partner/export')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN, AdminRole.STATE_MASTER, AdminRole.LOCAL_BDE)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({
    summary: 'Export partner commission ledger CSV for the selected period',
  })
  async exportPartnerFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    const { csv, filename } = await this.financeService.exportPartnerFinanceCsv(
      principal,
      query,
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return csv;
  }

  @Get('finance/carrier/export')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY, AdminRole.SUPER_ADMIN)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({
    summary: 'Export carrier settlement / transfer ledger CSV for the selected period',
  })
  async exportCarrierFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    const { csv, filename } = await this.financeService.exportCarrierFinanceCsv(
      principal,
      query,
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return csv;
  }

  @Get('finance/sender/export')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER, AdminRole.SUPER_ADMIN)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @ApiOperation({
    summary: 'Export sender charge / surcharge ledger CSV for the selected period',
  })
  async exportSenderFinance(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query(new ZodValidationPipe(financeQuerySchema)) query: FinanceQuery,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.financeService) throw new Error('FinanceService unavailable');
    const { csv, filename } = await this.financeService.exportSenderFinanceCsv(
      principal,
      query,
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return csv;
  }

  // ─── M12: Settlement Cycles & Disbursement ───────────────────────────────────

  @Get('cycles')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List fortnightly settlement cycles (Super Admin only)' })
  listCycles(
    @Query(new ZodValidationPipe(listCyclesQuerySchema))
    query: { page?: number; limit?: number },
  ) {
    if (!this.cyclesService) throw new Error('SettlementCyclesService unavailable');
    return this.cyclesService.listCycles({
      page: query.page,
      limit: query.limit,
    });
  }

  @Get('cycles/active')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Get or create current open settlement cycle' })
  getActiveCycle() {
    if (!this.cyclesService) throw new Error('SettlementCyclesService unavailable');
    return this.cyclesService.getOrCreateActiveCycle();
  }

  @Get('cycles/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Get settlement cycle breakdown and line items (Super Admin only)' })
  getCycleDetail(@Param('id', ParseUUIDPipe) id: string) {
    if (!this.cyclesService) throw new Error('SettlementCyclesService unavailable');
    return this.cyclesService.getCycleDetail(id);
  }

  @Post('cycles/run')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, StepUpGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Execute fortnightly settlement disbursement run (Super Admin only, supports dryRun)',
  })
  runDisbursement(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(runDisbursementSchema))
    input: RunDisbursementInput,
  ) {
    if (!this.cyclesService) throw new Error('SettlementCyclesService unavailable');
    return this.cyclesService.runDisbursement(principal, input);
  }

  // ─── M12: Daily Reconciliation & Anomaly Detection ──────────────────────────

  @Get('reconcile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Daily Stripe vs internal ledger reconciliation report with discrepancy detection',
  })
  getReconciliation(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    if (!this.reconcileService) throw new Error('ReconciliationService unavailable');
    return this.reconcileService.getReconciliationReport(principal, { from, to });
  }

  // ─── AU Invoicing, RCTI Agreements & Sequential Financial Documents (Spec §4, §5) ───

  @Get('rcti/template')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    AdminRole.SUPER_ADMIN,
    AdminRole.STATE_MASTER,
    AdminRole.LOCAL_BDE,
    AppRole.TRANSPORT_COMPANY,
  )
  @ApiOperation({ summary: 'Get active versioned RCTI agreement template' })
  getActiveRctiTemplate() {
    if (!this.financialDocs) throw new Error('FinancialDocumentsService unavailable');
    return this.financialDocs.getActiveRctiTemplate();
  }

  @Post('rcti/template')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Publish a new RCTI agreement version (Super Admin; preserves all old acceptances)',
  })
  publishRctiTemplate(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(publishRctiTemplateSchema))
    body: { title?: string; bodyText: string; isMandatory?: boolean },
  ) {
    if (!this.financialDocs) throw new Error('FinancialDocumentsService unavailable');
    return this.financialDocs.publishNewRctiTemplateVersion({
      ...body,
      actorAdminId: principal.id,
    });
  }

  @Post('rcti/accept')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Carrier accepts the active RCTI agreement version' })
  async acceptRcti(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(acceptRctiSchema)) body: { timezone?: string },
  ) {
    if (!this.financialDocs) throw new Error('FinancialDocumentsService unavailable');
    const companyId = await this.financialDocs.resolveUserCompanyId(principal.id);
    if (!companyId) {
      throw new Error('Carrier company context missing');
    }
    const { acceptance } = await this.financialDocs.acceptRctiAgreement({
      companyId,
      userId: principal.id,
      email: principal.email,
      timezone: body.timezone,
    });
    return acceptance;
  }

  @Get('documents')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    AdminRole.SUPER_ADMIN,
    AdminRole.STATE_MASTER,
    AdminRole.LOCAL_BDE,
    AppRole.SENDER,
    AppRole.TRANSPORT_COMPANY,
  )
  @ApiOperation({
    summary: 'List immutable financial documents (strictly role-scoped per Spec §2)',
  })
  listFinancialDocuments(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('jobId') jobId?: string,
  ) {
    if (!this.financialDocs) throw new Error('FinancialDocumentsService unavailable');
    return this.financialDocs.listDocumentsForRole({
      role: principal.role,
      userId: principal.id,
      jobId,
    });
  }

  @Post('jobs/:jobId/adjustments')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, StepUpGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'Issue sequential Adjustment Note (CLX-ADJ) and RCAN (CLX-RCAN) for a post-invoice cancellation/credit',
  })
  issueJobAdjustments(
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(issueAdjustmentSchema))
    body: {
      reason: string;
      deltaSenderExGstCents: number;
      deltaCarrierExGstCents: number;
    },
  ) {
    if (!this.financialDocs) throw new Error('FinancialDocumentsService unavailable');
    return this.financialDocs.issueAdjustmentNotesForJob({
      jobId,
      ...body,
      actorAdminId: principal.id,
    });
  }

  // ─── ATO & Accounting Exports: BAS, Template E, TPAR, SERR (Spec §4.5, §8, §9) ───

  @Get('reports/bas')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Clox BAS export (monthly or AU quarterly, JSON or CSV)' })
  async getBasReport(
    @Query('year') yearStr?: string,
    @Query('month') monthStr?: string,
    @Query('quarter') quarterStr?: string,
    @Query('format') format?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (!this.atoReporting) throw new Error('AtoReportingService unavailable');
    const now = new Date();
    const year = yearStr ? Number(yearStr) : now.getUTCFullYear();
    const range = quarterStr
      ? getAuQuarterRange(year, Number(quarterStr) as 1 | 2 | 3 | 4)
      : getMonthRange(year, monthStr ? Number(monthStr) : now.getUTCMonth() + 1);
    const report = await this.atoReporting.getBasReport(range);
    if (format === 'csv' && res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-bas-${report.periodKey}.csv"`,
      );
      return report.csv;
    }
    return report;
  }

  @Get('reports/carrier-statement')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN, AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary:
      'Template E: Carrier monthly or AU Financial Year payout statement (JSON, Xero/MYOB CSV, or PDF)',
  })
  async getCarrierStatement(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('companyId') companyIdParam?: string,
    @Query('fyStartYear') fyStartYearStr?: string,
    @Query('year') yearStr?: string,
    @Query('month') monthStr?: string,
    @Query('format') format?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (!this.atoReporting || !this.financialDocs) {
      throw new Error('Reporting services unavailable');
    }
    const companyId =
      principal.role === AdminRole.SUPER_ADMIN && companyIdParam
        ? companyIdParam
        : await this.financialDocs.resolveUserCompanyId(principal.id);
    if (!companyId) throw new Error('Carrier company context missing');

    const now = new Date();
    const range = fyStartYearStr
      ? getAuFinancialYearRange(Number(fyStartYearStr))
      : getMonthRange(
          yearStr ? Number(yearStr) : now.getUTCFullYear(),
          monthStr ? Number(monthStr) : now.getUTCMonth() + 1,
        );

    const stmt = await this.atoReporting.getCarrierPayoutStatement({
      companyId,
      ...range,
      includePdf: format === 'pdf',
    });

    if (format === 'csv' && res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-payout-statement-${stmt.periodKey}.csv"`,
      );
      return stmt.csv;
    }
    if (format === 'pdf' && res && stmt.pdfBuffer) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-payout-statement-${stmt.periodKey}.pdf"`,
      );
      res.send(stmt.pdfBuffer);
      return;
    }
    return stmt;
  }

  @Get('reports/tpar')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      'TPAR Annual Export (1 July – 30 June, payment-date basis, JSON / CSV / detail-csv / PDF)',
  })
  async getTparReport(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('fyStartYear') fyStartYearStr?: string,
    @Query('format') format?: string,
    @Query('persist') persistStr?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (!this.atoReporting) throw new Error('AtoReportingService unavailable');
    const now = new Date();
    const defaultFyStart =
      now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const range = getAuFinancialYearRange(
      fyStartYearStr ? Number(fyStartYearStr) : defaultFyStart,
    );

    const report = await this.atoReporting.generatePayeeReport({
      reportType: 'TPAR',
      ...range,
      actorAdminId: principal.id,
      persistRun: persistStr === 'true',
      includePdf: format === 'pdf',
    });

    if (format === 'csv' && res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-tpar-${report.periodKey}.csv"`,
      );
      return report.summaryCsv;
    }
    if (format === 'detail-csv' && res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-tpar-detail-${report.periodKey}.csv"`,
      );
      return report.detailCsv;
    }
    if (format === 'pdf' && res && report.summaryPdf) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-tpar-summary-${report.periodKey}.pdf"`,
      );
      res.send(report.summaryPdf);
      return;
    }
    return report;
  }

  @Post('reports/tpar/lodge')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Lock a TPAR/SERR export run as Lodged with ATO receipt ID (Spec §9.3)',
  })
  lodgeTparRun(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(lodgeTparSchema))
    body: { runId: string; receiptId: string },
  ) {
    if (!this.atoReporting) throw new Error('AtoReportingService unavailable');
    return this.atoReporting.lodgeReportRun({
      runId: body.runId,
      receiptId: body.receiptId,
      actorAdminId: principal.id,
    });
  }

  @Get('reports/serr')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'SERR Half-Year Export (1 Jul–31 Dec or 1 Jan–30 Jun, Spec §9.5)',
  })
  async getSerrReport(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('year') yearStr?: string,
    @Query('half') halfStr?: string,
    @Query('format') format?: string,
    @Query('force') forceStr?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (!this.atoReporting) throw new Error('AtoReportingService unavailable');
    const year = yearStr ? Number(yearStr) : new Date().getUTCFullYear();
    const half: 'H1' | 'H2' = halfStr === 'H1' ? 'H1' : 'H2';
    const range = getSerrHalfYearRange(year, half);

    const report = await this.atoReporting.generatePayeeReport({
      reportType: 'SERR',
      ...range,
      actorAdminId: principal.id,
      includePdf: format === 'pdf',
      forceWhenSerrDisabled: forceStr === 'true',
    });

    if (format === 'csv' && res) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="clox-serr-${report.periodKey}.csv"`,
      );
      return report.summaryCsv;
    }
    return report;
  }
}
