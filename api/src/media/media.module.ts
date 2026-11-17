import { Module } from '@nestjs/common';
import { MediaController } from './media.controller';
import { MediaVariantService } from './media-variant.service';

/**
 * Exposes the auth-gated media-view route (`GET /v1/media/view`). PosmMediaService is provided
 * by the @Global CaptureModule and StorageService by the @Global StorageModule, so no import is
 * needed here. MediaVariantService (generate-once thumbnail / watermarked renditions, its
 * concurrency limiter + single-flight) is module-local — ONE instance per process.
 */
@Module({
  controllers: [MediaController],
  providers: [MediaVariantService],
})
export class MediaModule {}
