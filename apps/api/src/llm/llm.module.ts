import { Module } from '@nestjs/common';
import { readLlmConfig } from './llm.config';
import { LlmController } from './llm.controller';
import { LlmService } from './llm.service';
import { ProviderRegistry } from './provider.registry';

@Module({
  controllers: [LlmController],
  exports: [LlmService],
  providers: [
    LlmService,
    {
      provide: ProviderRegistry,
      useFactory: () => new ProviderRegistry(readLlmConfig(process.env), fetch),
    },
  ],
})
export class LlmModule {}
