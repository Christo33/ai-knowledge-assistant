import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma.module';
import { SecurityService } from './security.service';

@Module({
  imports: [PrismaModule, AuthModule],
  providers: [SecurityService],
  exports: [SecurityService],
})
export class SecurityModule {}
