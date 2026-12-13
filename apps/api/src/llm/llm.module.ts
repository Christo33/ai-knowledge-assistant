import { SecurityService } from '../security/security.service';
import { SecurityModule } from '../security/security.module';
import { Module } from '@nestjs/common';
import { readLlmConfig } from './llm.config';
import { LlmController } from './llm.controller';
import { LlmService } from './llm.service';
import { ProviderRegistry } from './provider.registry';

@Module({
  imports: [SecurityModule],
  controllers: [LlmController],
  exports: [LlmService],
  providers: [
    LlmService,
    {
      provide: ProviderRegistry,
      inject: [SecurityService],
      useFactory: (security: SecurityService) =>
        new ProviderRegistry(
          readLlmConfig(process.env),
          security.fetch('inference'),
          security.fetch('inference', fetch, true),
        ),
    },
  ],
})
export class LlmModule {}
