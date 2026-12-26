import 'reflect-metadata';
import { INestApplication, Module, OnApplicationShutdown, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { config } from './config';
import { database } from './db/database';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuthGuard } from './auth/guard';
import { WalletController, PaymentController } from './finance/finance.controller';
import { Wallets } from './finance/wallets';
import { Payments } from './finance/payments';
import { IdempotencyInterceptor } from './finance/idempotency';
import { Dispatcher } from './jobs/dispatcher';
import { Webhooks } from './jobs/webhooks';

@Module({
  imports: [JwtModule.register({ secret: config.jwt })],
  controllers: [AuthController, WalletController, PaymentController],
  providers: [
    { provide: DataSource, useFactory: () => database().initialize() },
    AuthGuard,
    AuthService,
    Wallets,
    Payments,
    IdempotencyInterceptor,
    Webhooks,
    Dispatcher,
  ],
})
class AppModule implements OnApplicationShutdown {
  constructor(private readonly db: DataSource) {}
  async onApplicationShutdown() {
    await this.db.destroy();
  }
}
export async function createApp(): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: process.env.NODE_ENV === 'test' ? false : undefined,
    abortOnError: false,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      forbidUnknownValues: false,
    }),
  );
  const options = new DocumentBuilder()
    .setTitle('Payment Gateway')
    .setVersion('1.0')
    .setDescription(
      'All amounts are integers in minor currency units. Financial POST requests require Idempotency-Key.',
    )
    .addBearerAuth()
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, options), {
    jsonDocumentUrl: '/openapi.json',
  });
  return app;
}
