import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { CheckoutService } from '../checkout/checkout.service';
import { PaymentService } from '../payment/payment.service';
import { CartService } from '../cart/cart.service';
import { AdminConfigService } from '../admin-config/admin-config.service';
import {
  MAX_GUEST_ORDERS_PER_DAY,
  buildWhatsAppOrder,
  guestPlaceholderEmail,
  maskPhone,
  parseGuestOrder,
  whatsappDigits,
} from './guest-checkout.util';

const WEB = () =>
  (process.env.WEB_APP_URL || 'https://www.edudeen.com').replace(/\/$/, '');
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Guest Cash-on-Delivery checkout: a buyer who has not signed in orders with name, phone and address.
 * It reuses the signed-in flow end to end (createCheckout -> addShippingInCheckout -> codPayment) under a
 * guest account, so stock, prices, campaigns, COD rules and fees are exactly the same as for any buyer.
 *
 * Guest accounts: one per phone number (isGuest), no password, so nobody can sign in to them. A guest order is
 * never attached to a registered account, even one with the same phone or email, and no login token is issued.
 */
@Injectable()
export class GuestCheckoutService {
  private readonly logger = new Logger('GuestCheckout');
  // One guest order at a time per phone number in this process (a guest's cart is shared between its orders).
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly checkoutService: CheckoutService,
    private readonly paymentService: PaymentService,
    private readonly cartService: CartService,
    private readonly adminConfigService: AdminConfigService,
  ) {}

  async placeCodOrder(body: any) {
    const input = parseGuestOrder(body);
    const key = input.contact.phoneE164;
    if (this.inFlight.has(key)) {
      throw new HttpException(
        'Your order is already being placed. Please wait a moment.',
        HttpStatus.CONFLICT,
      );
    }
    const run = this.placeCodOrderInner(input).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, run);
    return run;
  }

  private async placeCodOrderInner(input: ReturnType<typeof parseGuestOrder>) {
    const { addressModel, orderModel } = this.databaseService.repositories;
    const guest = await this.findOrCreateGuest(input.contact);
    const userId = String(guest._id);

    const recent = await orderModel.countDocuments({
      userId,
      isDelete: false,
      createdAt: { $gte: new Date(Date.now() - DAY_MS) },
    });
    if (recent >= MAX_GUEST_ORDERS_PER_DAY) {
      throw new HttpException(
        'This number has placed several orders today. Please sign in, or message us on WhatsApp to order more.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // The delivery address for this order becomes the guest's only default address.
    await addressModel.updateMany(
      { userId, isDefault: true },
      { $set: { isDefault: false } },
    );
    const address: any = await (addressModel as any).create({
      userId,
      label: 'Delivery',
      recipientName: input.contact.name,
      phoneNumber: input.contact.phoneE164,
      addressLine1: input.address.addressLine1,
      addressLine2: input.address.addressLine2,
      city: input.address.city,
      state: input.address.state,
      zipCode: input.address.zipCode,
      country: 'Pakistan',
      isDefault: true,
    });
    const addressId = String(address._id);

    const single = input.lines.length === 1;
    try {
      let checkoutBody: any;
      if (single) {
        const [l] = input.lines;
        checkoutBody = {
          buyNow: {
            productId: l.productId,
            variantId: l.variantId,
            quantity: l.quantity,
          },
          addressId,
          currencyPreference: 'PKR',
          ...(input.shippingZoneId
            ? { shippingZoneId: input.shippingZoneId }
            : {}),
        };
      } else {
        await this.cartService.clearAllCarts(userId);
        for (const l of input.lines) {
          await this.cartService.addToCart(userId, undefined, {
            productId: l.productId,
            productVariantId: l.variantId,
            quantity: l.quantity,
          });
        }
        checkoutBody = {
          addressId,
          currencyPreference: 'PKR',
          ...(input.shippingZoneId
            ? { shippingZoneId: input.shippingZoneId }
            : {}),
        };
      }

      const created: any = await this.checkoutService.createCheckout(
        userId,
        checkoutBody,
      );
      const checkout = created?.data?.checkout;
      const checkoutId = checkout?._id ? String(checkout._id) : null;
      if (!checkoutId)
        throw new BadRequestException(
          'Could not start your order. Please try again.',
        );
      const unavailable = created?.data?.unavailableItems;
      if (Array.isArray(unavailable) && unavailable.length) {
        throw new BadRequestException(
          `Not available right now: ${unavailable.map((u: any) => u.name).join(', ')}. Please remove it and try again.`,
        );
      }
      if (created?.data?.cod && created.data.cod.available === false) {
        throw new BadRequestException(
          created.data.cod.reason ||
            'Cash on Delivery is not available for this order.',
        );
      }

      // Delivery is priced by createCheckout itself: with a zone when one was chosen, else each seller's own delivery
      // charge (the same as the signed-in checkout, which never calls addShippingInCheckout separately).
      const placed: any = await this.paymentService.codPayment(userId, {
        checkoutId,
      });
      const orders: any[] = placed?.data?.orders ?? [];
      const orderIds = orders
        .map((o) => o?.orderId ?? o?._id)
        .filter((id) => id && isValidObjectId(String(id)))
        .map(String);
      if (orderIds.length)
        await orderModel.updateMany(
          { _id: { $in: orderIds } },
          { $set: { isGuestOrder: true } },
        );

      this.logger.log(
        `guest COD order placed: ${orderIds.join(',')} (${maskPhone(input.contact.phoneE164)})`,
      );
      return {
        success: true,
        message:
          'Order placed. We will call or WhatsApp you to confirm before delivery.',
        data: {
          orders,
          contact: {
            name: input.contact.name,
            phone: maskPhone(input.contact.phoneE164),
          },
          deliverTo: { city: input.address.city },
        },
      };
    } finally {
      // A multi-item guest order goes through the guest's cart: leave nothing behind for the next order.
      if (!single)
        await this.cartService.clearAllCarts(userId).catch(() => undefined);
    }
  }

  /** The guest account for this phone number, made on first order. Never a registered (non-guest) account. */
  private async findOrCreateGuest(contact: {
    name: string;
    phoneE164: string;
    email: string | null;
  }) {
    const { userModel } = this.databaseService.repositories;
    const existing: any = await userModel.findOne({
      isGuest: true,
      phoneE164: contact.phoneE164,
      isDelete: false,
    });
    if (existing) {
      if (existing.status && existing.status !== 'active') {
        throw new BadRequestException(
          'Orders from this number cannot be placed online. Please message us on WhatsApp.',
        );
      }
      await userModel.updateOne(
        { _id: existing._id },
        {
          $set: {
            name: contact.name,
            ...(contact.email ? { guestContactEmail: contact.email } : {}),
          },
        },
      );
      return existing;
    }
    try {
      return await userModel.create({
        name: contact.name,
        email: guestPlaceholderEmail(contact.phoneE164),
        phone: contact.phoneE164,
        phoneE164: contact.phoneE164,
        phoneVerified: false,
        role: 'user',
        isGuest: true,
        isVerified: false,
        currencyPreference: 'PKR',
        guestContactEmail: contact.email,
      });
    } catch (err: any) {
      // Two first orders from one number at once (another server process): use the account the other one made.
      if (err?.code === 11000) {
        const again = await userModel.findOne({
          isGuest: true,
          phoneE164: contact.phoneE164,
          isDelete: false,
        });
        if (again) return again;
        // The placeholder email is taken by a non-guest account (should never happen): refuse rather than attach.
        throw new BadRequestException('Please sign in to place this order.');
      }
      throw err;
    }
  }

  /** wa.me link with a prefilled order message for one product, using the WhatsApp number set in admin. */
  async whatsappOrderLink(
    productId: string,
    variantId?: string,
    rawQuantity?: string,
  ) {
    if (!isValidObjectId(productId))
      throw new NotFoundException('Product not found');
    const number = await this.whatsappNumber();
    if (!number) return { success: true, data: { enabled: false } };

    const { productModel, productVariantModel } =
      this.databaseService.repositories;
    const product: any = await productModel
      .findOne({ _id: productId, status: 'active', isDelete: false })
      .select('name slug')
      .lean();
    if (!product) throw new NotFoundException('Product not found');
    const variantFilter: any =
      variantId && isValidObjectId(variantId)
        ? { _id: variantId, productId: String(productId) }
        : { productId: String(productId) };
    const variants: any[] = await productVariantModel
      .find({ ...variantFilter, status: 'active', isDelete: false })
      .select('price currency isDefault options')
      .lean();
    const variant = variants.find((v) => v.isDefault) ?? variants[0] ?? null;
    if (variantId && !variant)
      throw new NotFoundException('Product option not found');

    const q = Number(rawQuantity ?? 1);
    const quantity = Number.isInteger(q) && q >= 1 && q <= 99 ? q : 1;
    const label =
      Array.isArray(variant?.options) && variant.options.length
        ? variant.options
            .map((o: any) => o?.value)
            .filter(Boolean)
            .join(', ') || null
        : null;
    const { url, message } = buildWhatsAppOrder(number, {
      name: String(product.name ?? 'Item'),
      quantity,
      price: typeof variant?.price === 'number' ? variant.price : null,
      currency: variant?.currency ?? null,
      url: `${WEB()}/product/${product.slug || productId}?utm_source=whatsapp&utm_medium=order_button`,
      variantLabel: label,
    });
    return { success: true, data: { enabled: true, url, message } };
  }

  /** The admin-set WhatsApp number (homepage contact block), else WHATSAPP_ORDER_NUMBER from the environment. */
  private async whatsappNumber(): Promise<string | null> {
    try {
      const cfg: any = await this.adminConfigService.getPublicConfig();
      const fromAdmin = whatsappDigits(
        cfg?.data?.homeContent?.contact?.whatsapp,
      );
      if (fromAdmin) return fromAdmin;
    } catch {
      /* fall back to the environment */
    }
    return whatsappDigits(process.env.WHATSAPP_ORDER_NUMBER ?? '');
  }
}
