import { Injectable, Module, OnApplicationShutdown } from '@nestjs/common';
import { CollectionsApiKeyGuard } from '../collections/collections-api-key.guard';
import { PrismaModule } from '../prisma.module';
import { MonitoringController } from './monitoring.controller';
import { shutdownTelemetry } from './telemetry';

@Injectable()
class TelemetryShutdown implements OnApplicationShutdown {
  onApplicationShutdown() {
    return shutdownTelemetry();
  }
}

@Module({
  imports: [PrismaModule],
  controllers: [MonitoringController],
  providers: [CollectionsApiKeyGuard, TelemetryShutdown],
})
export class ObservabilityModule {}
