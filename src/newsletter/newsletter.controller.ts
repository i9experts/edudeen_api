import { Body, Controller, Get, Header, HttpCode, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { NewsletterService } from './newsletter.service';
import { SubscribeNewsletterDto } from './dto/subscribe-newsletter.dto';

// Public — no auth guard. Anyone (logged in or not) can subscribe from the footer.
@ApiTags('Newsletter (public)')
@Controller('api/newsletter')
export class NewsletterController {
  constructor(private readonly newsletterService: NewsletterService) {}

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('subscribe')
  subscribe(@Body() dto: SubscribeNewsletterDto) {
    return this.newsletterService.subscribe(dto.email, dto.source ?? 'footer');
  }

  @Get('unsubscribe/:token')
  @Header('Content-Type', 'text/html')
  unsubscribe(@Param('token') token: string) {
    return this.newsletterService.unsubscribeByToken(token);
  }

  /** RFC 8058 one-click: mail apps POST to the List-Unsubscribe link of the digest e-mails. Same effect as the GET link. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('unsubscribe/:token')
  @HttpCode(200)
  @Header('Content-Type', 'text/html')
  unsubscribeOneClick(@Param('token') token: string) {
    return this.newsletterService.unsubscribeByToken(token);
  }
}
