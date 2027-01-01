import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { GuestCheckoutService } from './guest-checkout.service';

@ApiTags('Guest Checkout')
@Controller('api')
export class GuestCheckoutController {
  constructor(private readonly guestCheckout: GuestCheckoutService) {}

  /**
   * Public: place a Cash-on-Delivery order without signing in.
   * Body: { items: [{ productId, variantId, quantity }], contact: { name, phone, email? },
   *         address: { addressLine1, addressLine2?, city, state?, zipCode? }, shippingZoneId, website? (honeypot, leave empty) }
   * Send an Idempotency-Key header so a double tap places one order.
   */
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseInterceptors(IdempotencyInterceptor)
  @Post('checkout/guest/cod')
  placeGuestCodOrder(@Body() body: any) {
    return this.guestCheckout.placeCodOrder(body);
  }

  /** Public: a wa.me link that opens WhatsApp with an order message for this product. data.enabled is false when no number is set. */
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('products/:productId/whatsapp-order')
  whatsappOrder(
    @Param('productId') productId: string,
    @Query('variantId') variantId?: string,
    @Query('quantity') quantity?: string,
  ) {
    return this.guestCheckout.whatsappOrderLink(
      productId,
      typeof variantId === 'string' ? variantId : undefined,
      typeof quantity === 'string' ? quantity : undefined,
    );
  }
}
