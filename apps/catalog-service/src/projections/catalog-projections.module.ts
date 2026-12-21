import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CatalogOutboxWorker } from './catalog-outbox.worker';
import { CatalogProjectionController } from './catalog-projection.controller';
import { CatalogProjectionService } from './catalog-projection.service';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [CatalogProjectionController],
  providers: [CatalogOutboxWorker, CatalogProjectionService],
  exports: [CatalogOutboxWorker, CatalogProjectionService],
})
export class CatalogProjectionsModule {}
