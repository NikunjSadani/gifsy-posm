import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { StorageModule } from '../storage/storage.module';
import { BulkJobRunner } from './bulk-job.runner';
import { SiteBulkEngine } from './site-bulk.engine';

/** The minimal context the Cloud Run Job worker boots: config + DB + storage + runner/engine. */
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, StorageModule],
  providers: [BulkJobRunner, SiteBulkEngine],
})
export class BulkWorkerModule {}
