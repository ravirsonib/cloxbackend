import { Global, Module } from '@nestjs/common';
import { RefCodeService } from './ref-code.service';

@Global()
@Module({
  providers: [RefCodeService],
  exports: [RefCodeService],
})
export class RefCodeModule {}
