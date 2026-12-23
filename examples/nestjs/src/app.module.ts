import { type Hotel, hotelFromEnv } from '@logbird/example-booking-service';
import { Inject, type MiddlewareConsumer, Module, type NestModule, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { AuditMiddleware, HOTEL } from './audit';
import { BookingsController } from './bookings.controller';

/**
 * Dependencies are named with `@Inject`, so this also works with compilers that emit no decorator metadata (esbuild).
 */
@Module({
  controllers: [BookingsController],
  providers: [{ provide: HOTEL, useFactory: hotelFromEnv }],
})
export class AppModule implements NestModule, OnApplicationBootstrap, OnApplicationShutdown {
  constructor(@Inject(HOTEL) private readonly hotel: Hotel) {}

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(AuditMiddleware).forRoutes('{*path}');
  }

  /** Nest is a long-lived process, so it can host the workers. With several instances, each may run them. */
  async onApplicationBootstrap() {
    await this.hotel.setup();
    await this.hotel.startWorkers();
  }

  /** Runs after the HTTP server has closed, so the last requests' events are included. */
  async onApplicationShutdown() {
    await this.hotel.close();
  }
}
