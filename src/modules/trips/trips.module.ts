import { Module, forwardRef } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AuditModule } from '../audit/audit.module';
import { NhvrModule } from '../nhvr/nhvr.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { SettlementsModule } from '../settlements/settlements.module';
import { GeolocationModule } from '../geolocation/geolocation.module';
import { TripsController } from './trips.controller';
import { TripReminderWatchdog } from './trip-reminder.watchdog';
import { TripsService } from './trips.service';

@Module({
  imports: [
    JwtModule.register({}),
    AuditModule,
    NotificationsModule,
    NhvrModule,
    GeolocationModule,
    forwardRef(() => PaymentsModule),
    forwardRef(() => SettlementsModule),
  ],
  controllers: [TripsController],
  providers: [TripsService, TripReminderWatchdog, JwtAuthGuard, RolesGuard],
  exports: [TripsService],
})
export class TripsModule {}
