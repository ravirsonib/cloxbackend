import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuLocalityService } from './au-locality.service';
import { GeolocationController } from './geolocation.controller';
import { ValhallaClientService } from './valhalla-client.service';
import { RealtimeGateway } from './realtime.gateway';

@Module({
  imports: [JwtModule.register({})],
  controllers: [GeolocationController],
  providers: [AuLocalityService, ValhallaClientService, RealtimeGateway, JwtAuthGuard],
  exports: [AuLocalityService, ValhallaClientService, RealtimeGateway],
})
export class GeolocationModule {}
