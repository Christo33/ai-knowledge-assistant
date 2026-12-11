import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { COLLECTIONS_AUTH_SCHEME } from './collections/collections-api-key.guard';

async function bootstrap() {
  const port = Number(process.env.API_PORT ?? 4200);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid API_PORT');
  }
  const app = await NestFactory.create(AppModule);
  app.setGlobalPrefix('api');
  app.enableCors({
    origin:
      process.env.AUTH_BROWSER_ORIGIN ??
      process.env.WEB_ORIGIN ??
      'http://localhost:4201',
    credentials: true,
  });
  app.enableShutdownHooks();
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  if (process.env.NODE_ENV === 'development') {
    const config = new DocumentBuilder()
      .setTitle('AI Knowledge Assistant')
      .setVersion('0.1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        COLLECTIONS_AUTH_SCHEME,
      )
      .build();
    SwaggerModule.setup(
      'docs',
      app,
      () => SwaggerModule.createDocument(app, config),
      {
        useGlobalPrefix: true,
      },
    );
  }
  await app.listen(port, '127.0.0.1');
}
bootstrap().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
