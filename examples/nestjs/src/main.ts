import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

const app = await NestFactory.create(AppModule);
// Without this, a SIGTERM skips onApplicationShutdown and loses the events in memory.
app.enableShutdownHooks();
await app.listen(4730, '127.0.0.1');
