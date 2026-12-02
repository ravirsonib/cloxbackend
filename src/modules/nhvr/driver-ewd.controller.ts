import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard, type AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AppRole } from '../../shared/types';
import { NhvrService } from './nhvr.service';
import {
  manualRecordSchema,
  reportMalfunctionSchema,
  resolveMalfunctionSchema,
  signDailySheetSchema,
  switchActivitySchema,
  updateSchemeSchema,
  type ManualRecordInput,
  type ReportMalfunctionInput,
  type ResolveMalfunctionInput,
  type SignDailySheetInput,
  type SwitchActivityInput,
  type UpdateSchemeInput,
} from './nhvr.types';

@ApiTags('driver-ewd')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(AppRole.DRIVER)
@Controller('driver/ewd')
export class DriverEwdController {
  constructor(private readonly nhvrService: NhvrService) {}

  @Get('status')
  @ApiOperation({ summary: 'Get current EWD status & fatigue countdown' })
  getStatus(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.nhvrService.getStatus(principal.id);
  }

  @Post('activity')
  @ApiOperation({ summary: 'Switch EWD activity (WORK / REST)' })
  switchActivity(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(switchActivitySchema)) body: SwitchActivityInput,
  ) {
    return this.nhvrService.switchActivity(principal.id, body);
  }

  @Get('records')
  @ApiOperation({ summary: 'Get EWD work/rest history records (up to 28 days, optionally filtered by tripId)' })
  getRecords(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('days') days?: string,
    @Query('tripId') tripId?: string,
  ) {
    const daysNum = days ? parseInt(days, 10) : 7;
    return this.nhvrService.getRecords(principal.id, daysNum, tripId);
  }

  @Get('sheets')
  @ApiOperation({ summary: 'Get 28-day EWD daily sheets for HVNL audit/inspection' })
  getDailySheets(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('days') days?: string,
  ) {
    const daysNum = days ? parseInt(days, 10) : 28;
    return this.nhvrService.getDailySheets(principal.id, daysNum);
  }

  @Post('records')
  @ApiOperation({ summary: 'Manual EWD entry / correction with reason' })
  createManualRecord(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(manualRecordSchema)) body: ManualRecordInput,
  ) {
    return this.nhvrService.createManualRecord(principal.id, body);
  }

  @Get('sheet/today')
  @ApiOperation({ summary: 'Get today 24-hour EWD sheet' })
  getTodaySheet(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.nhvrService.getTodaySheet(principal.id);
  }

  @Post('sheet/sign')
  @ApiOperation({ summary: 'Digitally sign daily sheet under s319 HVNL' })
  signDailySheet(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(signDailySheetSchema)) body: SignDailySheetInput,
  ) {
    return this.nhvrService.signDailySheet(principal.id, body);
  }

  @Post('roadside/pin')
  @ApiOperation({ summary: 'Generate temporary PIN for roadside inspection' })
  generateRoadsidePin(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.nhvrService.generateRoadsidePin(principal.id);
  }

  @Get('verify-chain')
  @ApiOperation({ summary: 'Verify tamper-evident SHA-256 hash chain for EWD records' })
  verifyChain(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.nhvrService.verifyRecordChain(principal.id);
  }

  @Get('malfunctions')
  @ApiOperation({ summary: 'List EWD malfunction reports' })
  getMalfunctions(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.nhvrService.getMalfunctions(principal.id);
  }

  @Post('malfunction')
  @ApiOperation({ summary: 'Report an EWD malfunction and log Written Work Diary fallback' })
  reportMalfunction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(reportMalfunctionSchema)) body: ReportMalfunctionInput,
  ) {
    return this.nhvrService.reportMalfunction(principal.id, body);
  }

  @Post('malfunction/:id/resolve')
  @ApiOperation({ summary: 'Resolve an active EWD malfunction' })
  resolveMalfunction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(resolveMalfunctionSchema)) body: ResolveMalfunctionInput,
  ) {
    return this.nhvrService.resolveMalfunction(principal.id, id, body);
  }

  @Post('scheme')
  @ApiOperation({ summary: 'Set active fatigue scheme (STANDARD_SOLO, STANDARD_TWO_UP, BFM_SOLO, AFM) and Two-Up co-driver' })
  updateScheme(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(updateSchemeSchema)) body: UpdateSchemeInput,
  ) {
    return this.nhvrService.updateScheme(principal.id, body);
  }
}

