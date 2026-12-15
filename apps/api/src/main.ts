import {
  json,
  static as staticFiles,
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import {
  initializeTelemetry,
  httpObservation,
  shutdownTelemetry,
  operationalLogger,
} from './observability/telemetry';
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

async function bootstrap() {
  const port = Number(process.env.API_PORT ?? 4200);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid API_PORT');
  }
  initializeTelemetry();
  const { AppModule } = await import('./app.module.js');
  const { COLLECTIONS_AUTH_SCHEME } =
    await import('./collections/collections-api-key.guard.js');
  const app = await NestFactory.create(AppModule, {
    logger: operationalLogger,
  });
  app.use(httpObservation);
  if (process.env.AKA_STATIC_WEB_ROOT) {
    const web = staticFiles(process.env.AKA_STATIC_WEB_ROOT, {
      redirect: false,
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/' || req.path.startsWith('/assets/'))
        web(req, res, next);
      else next();
    });
  }
  if (process.env.SSE_ENABLED === 'true') {
    const boundedJson = json({ limit: 8192, inflate: false });
    app.use(
      '/api/streams',
      (req: Request, res: Response, next: NextFunction) => {
        boundedJson(req, res, (error?: unknown) => {
          if (!error) {
            next();
            return;
          }
          const tooLarge =
            typeof error === 'object' &&
            error !== null &&
            'status' in error &&
            error.status === 413;
          res
            .status(tooLarge ? 413 : 400)
            .json({ code: 'invalid_stream_payload' });
        });
      },
    );
  }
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
  void error;
  operationalLogger.error();
  void shutdownTelemetry();
  process.exitCode = 1;
});
