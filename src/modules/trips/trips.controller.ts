import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  AppRole,
  tripBreakSchema,
  tripInductionConfirmSchema,
  tripLocationSchema,
  tripMassCheckSchema,
  tripNotifyApproachingSchema,
  tripPodFinalizeSchema,
  tripPodPhotoSchema,
  tripPodSignatureSchema,
  tripSafetyCheckSchema,
  tripStartSchema,
  type TripBreakInput,
  type TripInductionConfirmInput,
  type TripLocationInput,
  type TripMassCheckInput,
  type TripNotifyApproachingInput,
  type TripPodFinalizeInput,
  type TripPodPhotoInput,
  type TripPodSignatureInput,
  type TripSafetyCheckInput,
  type TripStartInput,
} from '../../shared/types';
import { CurrentPrincipal } from '../../common/decorators/current-admin.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard, type AuthenticatedPrincipal } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TripsService } from './trips.service';

@ApiTags('trips')
@Controller('trips')
export class TripsController {
  constructor(private readonly trips: TripsService) {}

  @Get('_status')
  @ApiOperation({ summary: 'Trips module status (M8/M9)' })
  status() {
    return { module: 'trips', status: 'ready', milestone: 'M10' };
  }

  @Get('mine')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Driver today / assigned trips' })
  mine(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.trips.listDriverTrips(principal);
  }

  @Get('fleet/live')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.TRANSPORT_COMPANY)
  @ApiOperation({ summary: 'Carrier live fleet trips with latest GPS and next stop' })
  fleetLive(@CurrentPrincipal() principal: AuthenticatedPrincipal) {
    return this.trips.getCarrierFleetLive(principal);
  }

  @Get('jobs/:jobId/track')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.SENDER)
  @ApiOperation({ summary: 'Sender tracking — only after Trip_Started' })
  track(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('jobId') jobId: string,
  ) {
    return this.trips.getSenderTracking(principal, jobId);
  }

  @Post('jobs/:jobId/start')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER, AppRole.TRANSPORT_COMPANY)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Start by jobId (driver only succeeds)' })
  startByJob(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('jobId') jobId: string,
    @Body(new ZodValidationPipe(tripStartSchema)) body: TripStartInput,
  ) {
    return this.trips.startByJobId(principal, jobId, body);
  }

  @Get(':tripId/pod')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER, AppRole.SENDER, AppRole.TRANSPORT_COMPANY)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — POD status + document keys (scoped)' })
  getPod(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
  ) {
    return this.trips.getTripPod(principal, tripId);
  }

  @Get(':tripId/documents/stops/:jobStopId/:kind')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER, AppRole.SENDER, AppRole.TRANSPORT_COMPANY)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({
    summary: 'M10 — download stop POD package / signature PDF (party ACL)',
  })
  async stopDocument(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Param('jobStopId') jobStopId: string,
    @Param('kind') kind: string,
  ) {
    if (kind !== 'pod-package' && kind !== 'signature-pdf') {
      throw new BadRequestException('kind must be pod-package or signature-pdf');
    }
    const file = await this.trips.getTripDocument(
      principal,
      tripId,
      kind,
      jobStopId,
    );
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      disposition: `attachment; filename="${file.filename}"`,
    });
  }

  @Get(':tripId/documents/:kind')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER, AppRole.SENDER, AppRole.TRANSPORT_COMPANY)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({
    summary: 'M10 — download trip POD / tax invoice / run sheet / EWD PDF (party ACL)',
  })
  async tripDocument(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Param('kind') kind: string,
  ) {
    if (
      kind !== 'pod' &&
      kind !== 'tax-invoice' &&
      kind !== 'run-sheet' &&
      kind !== 'ewd'
    ) {
      throw new BadRequestException(
        'kind must be pod, tax-invoice, run-sheet, or ewd',
      );
    }
    const file = await this.trips.getTripDocument(principal, tripId, kind);
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      disposition: `attachment; filename="${file.filename}"`,
    });
  }

  @Get(':tripId')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Driver trip detail + site access preview' })
  get(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
  ) {
    return this.trips.getDriverTrip(principal, tripId);
  }

  @Post(':tripId/safety-check')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Pre-trip safety checklist (fail locks vehicle)' })
  safety(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripSafetyCheckSchema)) body: TripSafetyCheckInput,
  ) {
    return this.trips.safetyCheck(principal, tripId, body);
  }

  @Post(':tripId/induction-confirm')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Confirm third-party site induction completed for this trip (non-blocking)' })
  confirmInduction(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripInductionConfirmSchema)) body: TripInductionConfirmInput,
  ) {
    return this.trips.confirmTripInduction(principal, tripId, body);
  }

  @Post(':tripId/mass-check')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Mass check — over declared blocks start (M9 surcharge)' })
  mass(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripMassCheckSchema)) body: TripMassCheckInput,
  ) {
    return this.trips.massCheck(principal, tripId, body);
  }

  @Post(':tripId/start')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Start trip — paid + safety + mass; online-only' })
  start(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripStartSchema)) body: TripStartInput,
  ) {
    return this.trips.startTrip(principal, tripId, body);
  }

  @Post(':tripId/break')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Taking break — pauses sender ETA/telemetry' })
  breakToggle(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripBreakSchema)) body: TripBreakInput,
  ) {
    return this.trips.toggleBreak(principal, tripId, body);
  }

  @Post(':tripId/locations')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'Post location sample (after start)' })
  location(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripLocationSchema)) body: TripLocationInput,
  ) {
    return this.trips.postLocation(principal, tripId, body);
  }

  @Post(':tripId/notify-approaching')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — driver early notify (sender + receiver email)' })
  notifyApproaching(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripNotifyApproachingSchema)) body: TripNotifyApproachingInput,
  ) {
    return this.trips.notifyApproaching(principal, tripId, body);
  }

  @Get(':tripId/pod/artifacts/:jobStopId/signature')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — download POD signature image for preview' })
  async podSignatureArtifact(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Param('jobStopId') jobStopId: string,
  ) {
    const file = await this.trips.getPodArtifact(principal, tripId, jobStopId, 'signature');
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      disposition: `inline; filename="${file.filename}"`,
    });
  }

  @Get(':tripId/pod/artifacts/:jobStopId/photos/:index')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — download POD goods photo for preview' })
  async podPhotoArtifact(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Param('jobStopId') jobStopId: string,
    @Param('index', ParseIntPipe) index: number,
  ) {
    const file = await this.trips.getPodArtifact(principal, tripId, jobStopId, 'photo', index);
    return new StreamableFile(file.stream, {
      type: file.mimeType,
      disposition: `inline; filename="${file.filename}"`,
    });
  }

  @Post(':tripId/pod/signature')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — receiver signs on driver SOG' })
  podSignature(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripPodSignatureSchema)) body: TripPodSignatureInput,
  ) {
    return this.trips.submitPodSignature(principal, tripId, body);
  }

  @Post(':tripId/pod/photos')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — attach goods photo for POD' })
  podPhoto(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripPodPhotoSchema)) body: TripPodPhotoInput,
  ) {
    return this.trips.addPodPhoto(principal, tripId, body);
  }

  @Post(':tripId/pod/finalize')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(AppRole.DRIVER)
  @ApiTags('trips', 'driver-app')
  @ApiOperation({ summary: 'M10 — finalize POD after SOG signature + photos' })
  podFinalize(
    @CurrentPrincipal() principal: AuthenticatedPrincipal,
    @Param('tripId') tripId: string,
    @Body(new ZodValidationPipe(tripPodFinalizeSchema)) body: TripPodFinalizeInput,
  ) {
    return this.trips.finalizePod(principal, tripId, body);
  }
}
