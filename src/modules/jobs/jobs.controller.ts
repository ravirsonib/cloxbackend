import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  AppRole,
  jobCreateSchema,
  jobReceiverUpdateSchema,
  jobSiteInductionUpdateSchema,
  jobRecommendSchema,
  jobRouteEstimateSchema,
  rateFloorPreviewSchema,
  type JobCreateInput,
  type JobReceiverUpdateInput,
  type JobSiteInductionUpdateInput,
  type JobRecommendInput,
  type JobRouteEstimateInput,
  type RateFloorPreviewInput,
} from '../../shared/types';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard, type AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { RateFloorService } from '../rate-floor/rate-floor.service';
import { JobsService } from './jobs.service';
import {
  MAX_JOB_CHARGEABLE_WEIGHT_KG,
  VEHICLE_CLASS_RANK,
  chargeableWeightKg,
  recommendVehicleClass,
} from './job-pricing.util';

@ApiTags('jobs')
@Controller('jobs')
export class JobsController {
  constructor(
    private readonly jobsService: JobsService,
    private readonly rateFloor: RateFloorService,
  ) {}

  @Get('_status')
  @ApiOperation({ summary: 'Jobs module status' })
  status() {
    return { module: 'jobs', status: 'ready', milestone: 'M6' };
  }

  @Get('meta/vehicle-classes')
  @ApiOperation({ summary: 'Vehicle class ranks + chargeable helper (FR-3)' })
  async vehicleMeta() {
    return this.jobsService.getVehicleClassesMeta();
  }

  @Get('meta/regions')
  @ApiOperation({ summary: 'List AU service regions + enabled status for booking & onboarding' })
  async regionsMeta() {
    return this.jobsService.getRegionsMeta();
  }

  @Get('meta/wait-policy')
  @ApiOperation({ summary: 'Free pickup/dropoff wait windows and waiting surcharge rate (geofence.v1)' })
  async waitPolicyMeta() {
    return this.jobsService.getWaitPolicyMeta();
  }

  @Post('meta/recommend')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Recommend vehicle class from dead weight + dimensions (50 t chargeable cap); optional peakOnboardKg for multi-stop class',
  })
  async recommend(@Body(new ZodValidationPipe(jobRecommendSchema)) body: JobRecommendInput) {
    const chargeable = chargeableWeightKg(body);
    const volumetricKg = (body.lengthCm * body.widthCm * body.heightCm) / 4000;
    const classWeightKg =
      body.peakOnboardKg != null && Number.isFinite(body.peakOnboardKg)
        ? Math.max(body.peakOnboardKg, volumetricKg)
        : chargeable;
    const classes = await this.jobsService.getActiveVehicleClasses();
    const recommended = recommendVehicleClass(classWeightKg, body, classes, {
      loadTypes: body.loadTypes,
    });
    const matchedClass = classes.find((c) => c.code === recommended);
    return {
      chargeableWeightKg: chargeable,
      peakOnboardKg: body.peakOnboardKg ?? null,
      classWeightKg,
      recommendedVehicleClass: recommended,
      maxChargeableWeightKg: matchedClass?.maxChargeableWeightKg ?? MAX_JOB_CHARGEABLE_WEIGHT_KG,
    };
  }

  @Get('site-inductions')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'List saved per-site induction links for the sender company (auto-fill)' })
  listSiteInductions(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.jobsService.listSenderSiteInductions(principal);
  }

  @Post('route-estimate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary: 'Suggest distance/duration from pickup + drop (editable by sender on save)',
  })
  routeEstimate(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(jobRouteEstimateSchema)) body: JobRouteEstimateInput,
  ) {
    return this.jobsService.previewRoute(body, principal);
  }

  /** Guest compose (no account yet): same read-only preview, IP rate-limited. */
  @Post('public/route-estimate')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Guest preview: suggest distance/duration (no auth, rate-limited, read-only)',
  })
  publicRouteEstimate(
    @Body(new ZodValidationPipe(jobRouteEstimateSchema)) body: JobRouteEstimateInput,
  ) {
    return this.jobsService.previewRoute(body);
  }

  @Post('pricing/floor')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER, AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary: 'Preview sender-facing hard rate floor for class + mode (Wave 1)',
  })
  pricingFloor(
    @Body(new ZodValidationPipe(rateFloorPreviewSchema)) body: RateFloorPreviewInput,
  ) {
    return this.buildRateFloorPreview(body);
  }

  /** Guest compose (no account yet): same read-only floor preview, IP rate-limited. */
  @Post('public/pricing-floor')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Guest preview: minimum price floor (no auth, rate-limited, read-only)',
  })
  publicPricingFloor(
    @Body(new ZodValidationPipe(rateFloorPreviewSchema)) body: RateFloorPreviewInput,
  ) {
    return this.buildRateFloorPreview(body);
  }

  private async buildRateFloorPreview(body: RateFloorPreviewInput) {
    const result = await this.rateFloor.calculate({
      vehicleClassCode: body.vehicleClassCode,
      pricingModel: body.pricingModel,
      distanceKm: body.distanceKm,
      billableHours: body.billableHours,
      at: body.at ? new Date(body.at) : null,
      pickupState: body.pickupState,
      bodyCode: body.bodyCode,
      requiresReefer: body.requiresReefer,
      requiresDg: body.requiresDg,
      requiresMezzanineFloor: body.requiresMezzanineFloor,
      backhaul: body.backhaul,
    });
    return {
      floorExGstCents: result.floorExGstCents,
      floorIncGstCents: result.floorIncGstCents,
      versionId: result.versionId,
      versionLabel: result.versionLabel,
      currency: 'AUD',
      breakdown: result.breakdown,
      message: `Minimum price for this job is A$${(result.floorExGstCents / 100).toFixed(2)} ex GST (A$${(result.floorIncGstCents / 100).toFixed(2)} inc GST).`,
    };
  }

  @Get()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'List sender jobs' })
  list(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.jobsService.listSenderJobs(principal);
  }

  @Get(':id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Get job + masked proposals' })
  get(@CurrentPrincipal() principal: AuthenticatedPrincipal, @Param('id') id: string) {
    return this.jobsService.getJobForSender(principal, id);
  }

  @Post()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Create draft job (canDraft required)' })
  create(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(jobCreateSchema)) body: JobCreateInput,
  ) {
    return this.jobsService.createJob(principal, body);
  }

  @Patch(':id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary: 'Full job update before accept/payment (canDraft required)',
  })
  update(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(jobCreateSchema)) body: JobCreateInput,
  ) {
    return this.jobsService.updateJob(principal, id, body);
  }

  @Patch(':id/receiver')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary: 'Update receiver details after payment until AT_DROPOFF',
  })
  updateReceiver(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(jobReceiverUpdateSchema)) body: JobReceiverUpdateInput,
  ) {
    return this.jobsService.updateJobReceiver(principal, id, body);
  }

  @Patch(':id/site-induction')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary: 'Update site induction link / instructions (even after award) and notify assigned driver & carrier',
  })
  updateSiteInduction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(jobSiteInductionUpdateSchema)) body: JobSiteInductionUpdateInput,
  ) {
    return this.jobsService.updateJobSiteInduction(principal, id, body);
  }

  @Post(':id/request-publish')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary:
      'Request live publish — publishes when canPublishLive, else stamps publishRequestedAt and returns onboarding next step',
  })
  requestPublish(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
  ) {
    return this.jobsService.requestPublishJob(principal, id);
  }

  @Post(':id/publish')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Publish draft → BIDDING (canPublishLive / Ops + invoice required)' })
  publish(@CurrentPrincipal() principal: AuthenticatedPrincipal, @Param('id') id: string) {
    return this.jobsService.publishJob(principal, id);
  }

  @Get(':id/proposals/:proposalId/charge-preview')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Preview sender platform fee + charge total before accept' })
  previewCharge(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Param('proposalId') proposalId: string,
  ) {
    return this.jobsService.previewProposalCharge(principal, id, proposalId);
  }

  @Post(':id/proposals/:proposalId/shortlist')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({
    summary: 'Shortlist a proposal (Shortlist-first induction mode reveals induction link to shortlisted carrier)',
  })
  shortlistProposal(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Param('proposalId') proposalId: string,
  ) {
    return this.jobsService.shortlistProposal(principal, id, proposalId);
  }

  @Post(':id/proposals/:proposalId/accept')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Accept proposal → PaymentIntent + assignment (M7 Model A)' })
  accept(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id') id: string,
    @Param('proposalId') proposalId: string,
  ) {
    return this.jobsService.acceptProposal(principal, id, proposalId);
  }

  @Post(':id/cancel')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Cancel unawarded job → frees carrier assets and marks proposals EXPIRED' })
  cancel(@CurrentPrincipal() principal: AuthenticatedPrincipal, @Param('id') id: string) {
    return this.jobsService.cancelJob(principal, id);
  }
}
