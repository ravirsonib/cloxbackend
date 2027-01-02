import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  AppRole,
  carrierScheduleCreateSchema,
  driverScheduleReviewSchema,
  proposalSubmitSchema,
  carrierCapabilitiesSchema,
  carrierDriverInviteSchema,
  carrierDriverInductionUpsertSchema,
  carrierDriverResendSchema,
  carrierDriverScopeUpdateSchema,
  carrierProfileSchema,
  carrierRegisterSchema,
  carrierSubmitVerificationSchema,
  assignmentReassignSchema,
  carrierVehicleSchema,
  companyProfileChangeRequestSchema,
  companyProfileSelfSchema,
  fleetDisableReasonSchema,
  fleetPlusUpgradeSchema,
  vehicleCostEntrySchema,
  vehicleCostProfileSchema,
  vehicleFuelLogSchema,
  vehicleServiceLogSchema,
  type AssignmentReassignInput,
  type CarrierScheduleCreateInput,
  type DriverScheduleReviewInput,
  type ProposalSubmitInput,
  type CarrierCapabilitiesInput,
  type CarrierDriverInviteInput,
  type CarrierDriverInductionUpsertInput,
  type CarrierDriverResendInput,
  type CarrierDriverScopeUpdateInput,
  type CarrierProfileInput,
  type CarrierRegisterInput,
  type CarrierSubmitVerificationInput,
  type CarrierVehicleInput,
  type CompanyProfileChangeRequestInput,
  type CompanyProfileSelfInput,
  type FleetDisableReasonInput,
  type FleetPlusUpgradeInput,
  type VehicleCostEntryInput,
  type VehicleCostProfileInput,
  type VehicleFuelLogInput,
  type VehicleServiceLogInput,
} from '../../shared/types';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard, type AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { hashValue } from '../../common/utils/crypto';
import { CompanyProfileService } from '../../common/services/company-profile.service';
import { DriverScheduleService } from '../driver/driver-schedule.service';
import { MatchingService } from '../matching/matching.service';
import { CarrierService } from './carrier.service';
import { FleetPlusService } from './fleet-plus.service';
import { FleetProfitService } from './fleet-profit.service';

@ApiTags('carrier')
@Controller('carrier')
export class CarrierController {
  constructor(
    private readonly carrierService: CarrierService,
    private readonly matchingService: MatchingService,
    private readonly companyProfileService: CompanyProfileService,
    private readonly scheduleService: DriverScheduleService,
    private readonly fleetPlusService: FleetPlusService,
    private readonly fleetProfitService: FleetProfitService,
  ) {}

  @Post('register')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Register new transport company (then OTP login)' })
  register(
    @Body(new ZodValidationPipe(carrierRegisterSchema)) body: CarrierRegisterInput,
    @Headers('x-forwarded-for') forwardedFor?: string,
  ) {
    const ip = forwardedFor?.split(',')[0]?.trim();
    return this.carrierService.register(body, ip ? { ipHash: hashValue(ip) } : undefined);
  }

  @Get('onboarding')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Carrier onboarding status + go/no-go' })
  onboarding(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.getOnboarding(principal);
  }

  @Put('profile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Save legal entity profile' })
  profile(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierProfileSchema)) body: CarrierProfileInput,
  ) {
    return this.carrierService.updateProfile(principal, body);
  }

  @Get('company-profile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Post-approval company profile + pending Ops change request' })
  getCompanyProfile(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.companyProfileService.getProfile(principal);
  }

  @Patch('company-profile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Self-serve update (trading name, phone, service regions)' })
  patchCompanyProfileSelf(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(companyProfileSelfSchema)) body: CompanyProfileSelfInput,
  ) {
    return this.companyProfileService.updateSelf(principal, body);
  }

  @Post('company-profile/change-request')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Request Ops approval for KYB field changes' })
  postCompanyProfileChangeRequest(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(companyProfileChangeRequestSchema))
    body: CompanyProfileChangeRequestInput,
  ) {
    return this.companyProfileService.requestChange(principal, body);
  }

  @Post('connect/setup')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Create Stripe Connect Express + Account Link (or mock)' })
  connectSetup(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.createConnectOnboarding(principal);
  }

  @Post('connect/confirm')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Confirm Connect payouts enabled → continue wizard' })
  connectConfirm(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.confirmConnect(principal);
  }

  @Get('connect/status')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Carrier Stripe Connect payout status & masked default bank account' })
  connectStatus(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.getConnectStatus(principal);
  }

  @Post('connect/manage-link')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary: 'Create single-use Stripe Express Dashboard or account update link to change payout bank details',
  })
  connectManageLink(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body() body?: { returnPath?: string },
  ) {
    return this.carrierService.createConnectManageLink(principal, {
      returnPath: typeof body?.returnPath === 'string' ? body.returnPath : undefined,
    });
  }

  @Get('vehicles')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'List company fleet vehicles' })
  listVehicles(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.listVehicles(principal);
  }

  @Get('vehicles/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Get one fleet vehicle with compliance summary' })
  getVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.getVehicle(principal, id);
  }

  @Post('vehicles')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Add fleet vehicle (onboarding seed or post bid-eligible)' })
  addVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierVehicleSchema)) body: CarrierVehicleInput,
  ) {
    return this.carrierService.addVehicle(principal, body);
  }

  @Patch('vehicles/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary:
      'Update fleet vehicle fields (capacity changes blocked while on an active trip)',
  })
  updateVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(carrierVehicleSchema)) body: CarrierVehicleInput,
  ) {
    return this.carrierService.updateVehicle(principal, id, body);
  }

  @Post('vehicles/:id/disable')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Disable (suspend) a vehicle with reason' })
  disableVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fleetDisableReasonSchema)) body: FleetDisableReasonInput,
  ) {
    return this.carrierService.disableVehicle(principal, id, body);
  }

  @Post('vehicles/:id/retire')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Retire a vehicle with reason' })
  retireVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fleetDisableReasonSchema)) body: FleetDisableReasonInput,
  ) {
    return this.carrierService.retireVehicle(principal, id, body);
  }

  @Post('vehicles/:id/reactivate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Reactivate a disabled or retired vehicle' })
  reactivateVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.reactivateVehicle(principal, id);
  }

  @Delete('vehicles/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary: 'Permanently delete a never-assigned vehicle (unused fleet entry)',
  })
  deleteVehicle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.deleteVehicle(principal, id);
  }

  @Get('drivers')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'List company drivers' })
  listDrivers(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.listDrivers(principal);
  }

  @Post('drivers/invite')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Invite driver with single-use token + email' })
  inviteDriver(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierDriverInviteSchema)) body: CarrierDriverInviteInput,
  ) {
    return this.carrierService.inviteDriver(principal, body);
  }

  @Patch('drivers/:id/scope')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Update driver operating scope (LOCAL, LINEHAUL, or BOTH)' })
  updateDriverScope(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(carrierDriverScopeUpdateSchema))
    body: CarrierDriverScopeUpdateInput,
  ) {
    return this.carrierService.updateDriverScope(principal, id, body);
  }

  @Get('drivers/:id/inductions')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'List stored completed site inductions for a driver' })
  listDriverInductions(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.listDriverInductions(principal, id);
  }

  @Post('drivers/:id/inductions')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Add or update a completed site induction on a driver profile' })
  upsertDriverInduction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(carrierDriverInductionUpsertSchema))
    body: CarrierDriverInductionUpsertInput,
  ) {
    return this.carrierService.upsertDriverInduction(principal, id, body);
  }

  @Delete('drivers/:id/inductions/:inductionId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Remove a stored site induction from a driver profile' })
  deleteDriverInduction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('inductionId', ParseUUIDPipe) inductionId: string,
  ) {
    return this.carrierService.deleteDriverInduction(principal, id, inductionId);
  }

  @Post('drivers/:id/disable')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Disable (suspend) a driver with reason' })
  disableDriver(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(fleetDisableReasonSchema)) body: FleetDisableReasonInput,
  ) {
    return this.carrierService.disableDriver(principal, id, body);
  }

  @Post('drivers/:id/reactivate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Reactivate a disabled driver' })
  reactivateDriver(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.reactivateDriver(principal, id);
  }

  @Delete('drivers/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary: 'Permanently delete a never-assigned driver (cancel invite / unused profile)',
  })
  deleteDriver(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.carrierService.deleteDriver(principal, id);
  }

  @Post('drivers/invite/resend')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Resend driver invite (new token)' })
  resendInvite(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierDriverResendSchema)) body: CarrierDriverResendInput,
  ) {
    return this.carrierService.resendDriverInvite(principal, body);
  }

  @Put('capabilities')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Set capabilities + service regions' })
  capabilities(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierCapabilitiesSchema)) body: CarrierCapabilitiesInput,
  ) {
    return this.carrierService.updateCapabilities(principal, body);
  }

  @Post('verification/submit')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Submit CARRIER_KYB docs for Ops review' })
  submit(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierSubmitVerificationSchema))
    body: CarrierSubmitVerificationInput,
  ) {
    return this.carrierService.submitVerification(principal, body);
  }

  @Get('bid-eligibility')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Go/no-go: can bid?' })
  bidEligibility(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.carrierService.getBidEligibility(principal);
  }

  @Get('fleet/drivers/bid-check/:jobId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary:
      'Check fleet drivers for a job window (schedule + optional vehicle licence/NHVR gates)',
  })
  checkFleetDriversBid(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('jobId', ParseUUIDPipe) jobId: string,
    @Query('vehicleId') vehicleId?: string,
  ) {
    return this.matchingService.checkFleetDriversAvailabilityForJob(
      principal,
      jobId,
      vehicleId,
    );
  }

  @Get('fleet/schedule')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Get unified fleet schedule and driver time-off feed' })
  getFleetSchedule(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('driverId') driverId?: string,
  ) {
    return this.scheduleService.getCarrierFleetSchedule(principal, { from, to, driverId });
  }

  @Post('fleet/schedule')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Directly schedule driver time-off / roster block by carrier' })
  createDriverSchedule(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(carrierScheduleCreateSchema)) body: CarrierScheduleCreateInput,
  ) {
    return this.scheduleService.createDriverScheduleByCarrier(principal, body);
  }

  @Patch('fleet/schedule/:id/review')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Approve or reject a driver time-off request' })
  reviewDriverSchedule(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(driverScheduleReviewSchema)) body: DriverScheduleReviewInput,
  ) {
    return this.scheduleService.reviewDriverSchedule(principal, id, body);
  }

  @Post('bids')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Submit bid (delegates to matching)' })
  bid(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(proposalSubmitSchema)) body: ProposalSubmitInput,
  ) {
    return this.matchingService.submitProposal(principal, body);
  }

  @Post('assignments/:id/reassign')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Reassign vehicle/driver on locked assignment with active trip' })
  reassignAssignment(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(assignmentReassignSchema)) body: AssignmentReassignInput,
  ) {
    return this.carrierService.reassignAssignment(principal, id, body);
  }

  @Get('fleet-plus')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Fleet+ entitlement status (trial / subscription)' })
  getFleetPlus(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.fleetPlusService.getFleetPlus(principal);
  }

  @Post('fleet-plus/start-trial')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Start Fleet+ 14-day free trial' })
  startFleetPlusTrial(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.fleetPlusService.startTrial(principal);
  }

  @Post('fleet-plus/upgrade')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({
    summary:
      'Activate Starter/Growth/Enterprise (mock subscription now; live Stripe Billing via webhook applyStripeSubscription)',
  })
  upgradeFleetPlus(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Body(new ZodValidationPipe(fleetPlusUpgradeSchema)) body: FleetPlusUpgradeInput,
  ) {
    return this.fleetPlusService.upgradeTier(principal, body.tier);
  }

  @Get('fleet/analytics')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Fleet+ profit / utilisation analytics (AC1–AC4)' })
  getFleetAnalytics(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.fleetProfitService.getAnalytics(principal, { from, to });
  }

  @Get('fleet/suggest/:jobId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Smart allocation suggestions (closest / least idle / most profitable)' })
  suggestFleetAssets(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.matchingService.suggestFleetAssetsForJob(principal, jobId);
  }

  @Patch('vehicles/:id/cost-profile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Update Fleet+ vehicle cost / service profile' })
  updateVehicleCostProfile(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(vehicleCostProfileSchema)) body: VehicleCostProfileInput,
  ) {
    return this.fleetPlusService.updateCostProfile(principal, id, body);
  }

  @Post('vehicles/:id/fuel-logs')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Log fuel purchase against a vehicle' })
  addVehicleFuelLog(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(vehicleFuelLogSchema)) body: VehicleFuelLogInput,
  ) {
    return this.fleetPlusService.addFuelLog(principal, id, body);
  }

  @Post('vehicles/:id/cost-entries')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Log wage / toll / maintenance / other cost' })
  addVehicleCostEntry(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(vehicleCostEntrySchema)) body: VehicleCostEntryInput,
  ) {
    return this.fleetPlusService.addCostEntry(principal, id, body);
  }

  @Get('vehicles/:id/costs')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'List fuel logs and cost entries for a vehicle' })
  listVehicleCosts(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.fleetPlusService.listVehicleCosts(principal, id, { from, to });
  }

  @Delete('vehicles/:id/fuel-logs/:logId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Delete a fuel log entry for a vehicle' })
  deleteVehicleFuelLog(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('logId', ParseUUIDPipe) logId: string,
  ) {
    return this.fleetPlusService.deleteFuelLog(principal, id, logId);
  }

  @Delete('vehicles/:id/cost-entries/:entryId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Delete an operating cost entry for a vehicle' })
  deleteVehicleCostEntry(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('entryId', ParseUUIDPipe) entryId: string,
  ) {
    return this.fleetPlusService.deleteCostEntry(principal, id, entryId);
  }

  @Post('vehicles/:id/service-log')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Log service odometer; optionally clear MAINTENANCE' })
  logVehicleService(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(vehicleServiceLogSchema)) body: VehicleServiceLogInput,
  ) {
    return this.fleetPlusService.logService(principal, id, body);
  }

  @Get('vehicles/:id/maintenance-orders')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'List maintenance work orders for a vehicle' })
  listVehicleMaintenanceOrders(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.fleetPlusService.listWorkOrders(principal, id);
  }
}
