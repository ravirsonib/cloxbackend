import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { ProblemDetailsFilter } from './common/filters/problem-details.filter';
import type { AppEnv } from './config/env.validation';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    rawBody: true,
  });
  const config = app.get(ConfigService<AppEnv, true>);
  const logger = app.get(Logger);

  app.disable('x-powered-by');
  if (config.get('NODE_ENV', { infer: true }) === 'production') {
    app.set('trust proxy', 1);
  }

  // Default Nest/Express JSON limit is ~100kb — too small for POD photo data URLs.
  app.useBodyParser('json', { limit: '12mb' });
  app.useBodyParser('urlencoded', { limit: '12mb', extended: true });

  app.useLogger(logger);
  app.setGlobalPrefix(config.get('API_PREFIX', { infer: true }));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalFilters(new ProblemDetailsFilter());

  const origins = config
    .get('CORS_ORIGINS', { infer: true })
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: origins,
    credentials: true,
  });

  const nodeEnv = config.get('NODE_ENV', { infer: true });
  const enableOpenApi =
    config.get('ENABLE_OPENAPI', { infer: true }) || nodeEnv !== 'production';

  if (enableOpenApi) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('CLOX API')
        .setDescription(
          'Phase 1 modular monolith: pre-launch leads + Phase 1 bounded contexts (identity, jobs, trips, payments, …).',
        )
        .setVersion('0.2.0')
        .addBearerAuth()
        .addTag(
          'driver-app',
          'APIs consumed by the DRIVER mobile app (role + shared auth/identity/docs)',
        )
        .addTag('health')
        .addTag('leads')
        .addTag('auth')
        .addTag('admin')
        .addTag('identity')
        .addTag('compliance')
        .addTag('documents')
        .addTag('driver')
        .addTag('driver-schedule')
        .addTag('jobs')
        .addTag('matching')
        .addTag('trips')
        .addTag('payments')
        .addTag('settlements')
        .addTag('geolocation')
        .addTag('notifications')
        .addTag('exceptions')
        .addTag('ops')
        .addTag('audit')
        .addTag('sender')
        .build(),
    );
    SwaggerModule.setup('docs', app, document, {
      useGlobalPrefix: true,
    });
    logger.log('OpenAPI available at /v1/docs');
  }

  const port = config.get('PORT', { infer: true });
  await app.listen(port);
  logger.log(
    `CLOX API listening on http://localhost:${port}/${config.get('API_PREFIX', { infer: true })}`,
  );
}

void bootstrap();
