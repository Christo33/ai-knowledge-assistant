import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma.module';
import { AccessService } from './access.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [AuthController],
  providers: [AuthService, AccessService],
  exports: [AuthService, AccessService],
})
export class AuthModule {}
