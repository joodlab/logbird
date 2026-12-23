import type { Hotel, Session } from '@logbird/example-booking-service';
import type { Audit } from '@logbird/sdk/integration';
import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentAudit, CurrentSession, HOTEL, SessionGuard } from './audit';

@Controller('bookings')
@UseGuards(SessionGuard)
export class BookingsController {
  constructor(@Inject(HOTEL) private readonly hotel: Hotel) {}

  @Post(':id/confirm')
  @HttpCode(200)
  async confirm(@Param('id') id: string, @Body('guestNote') guestNote: unknown, @CurrentSession() session: Session, @CurrentAudit() audit: Audit) {
    if (guestNote !== undefined && (typeof guestNote !== 'string' || guestNote.length > 500)) {
      throw new BadRequestException('guestNote must be text of at most 500 characters');
    }
    const result = await this.hotel.confirm(audit, session, id, guestNote);
    if (result.status === 'not_found') throw new NotFoundException('No such booking');
    return { id, status: result.booking.status, changed: result.status === 'confirmed' };
  }

  /** The read key stays on the server, and the tenant comes from the session. The caller chooses only the id and page. */
  @Get(':id/history')
  async history(@Param('id') id: string, @Query('cursor') cursor: string | undefined, @CurrentSession() session: Session) {
    try {
      return await this.hotel.history(session, id, cursor);
    } catch {
      throw new BadGatewayException('The history is unavailable. Try again.');
    }
  }
}
