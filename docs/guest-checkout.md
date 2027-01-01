# Guest Cash-on-Delivery checkout and the WhatsApp order button

Two new public API endpoints let a visitor buy without creating an account. The web and mobile apps need to add the screens described below; until they do, nothing changes for buyers.

## 1. Guest COD checkout

`POST /api/checkout/guest/cod` (no login)

Send an `Idempotency-Key` header with a new UUID for each order attempt, so a double tap places one order. The limit is 5 requests a minute per IP.

```json
{
  "items": [{ "productId": "<24-hex>", "variantId": "<24-hex>", "quantity": 1 }],
  "contact": { "name": "Ayesha Khan", "phone": "0300 1234567", "email": "optional@example.com" },
  "address": { "addressLine1": "House 12, Street 4, Gulberg", "addressLine2": "", "city": "Lahore", "state": "Punjab", "zipCode": "" },
  "shippingZoneId": "<24-hex, from GET /api/checkout/getShippingZones>",
  "website": ""
}
```

**Fields:**

- `items`: 1–10 lines, quantity 1–20 each. Repeated lines for the same option are merged.
- `contact.phone`: a Pakistani mobile in any common form (0300…, 300…, +92…), or an international number with + or 00.
- `contact.email`: optional.
- `address`: only `addressLine1` and `city` are required.
- `website`: a honeypot field. Keep it in the form but hide it from people (for example, visually hidden and `tabindex="-1"`), and send it empty. Bots that fill it in are rejected.

**Success (200):**

```json
{ "success": true,
  "message": "Order placed. We will call or WhatsApp you to confirm before delivery.",
  "data": { "orders": [{ "orderId": "...", "orderNumber": "...", "...": "same shape as /api/payment/cod-payment" }],
            "contact": { "name": "Ayesha Khan", "phone": "+92 300 ***4567" },
            "deliverTo": { "city": "Lahore" } } }
```

**Errors:**

- **400:** shows a buyer-readable `message`. Examples: an invalid phone, an item out of stock, a seller that doesn't take COD, or no delivery to the chosen zone.
- **409:** an order for the same number is already being placed.
- **429:** more than 3 orders from one number in 24 hours, or too many requests.

**How it works:**

- It runs the normal checkout (`create-checkout`, then `addShippingInCheckout`, then `cod-payment`) under a guest account, so prices, stock, campaigns, COD limits and fees are the same as for a signed-in buyer.
- **Guest accounts:**
  - There is one per phone number (`isGuest: true`).
  - They have no password, so nobody can sign in to them.
  - The email field holds a placeholder (`guest-<digits>@guest.edudeen.invalid`). The real email, if one is given, is kept in `guestContactEmail`.
  - A guest order is never attached to a registered account, and no login token is returned.
- Orders are flagged `isGuestOrder: true`. The phone number is not verified, so **call or WhatsApp the buyer to confirm before dispatch.**
- Guest checkout is for physical items only. Digital items can't be paid cash on delivery and still need an account.

**Suggested UI:**

- On the product page and in the cart, show "Buy now (Cash on Delivery)" for visitors who aren't signed in.
- Open a one-page form with these fields: name, mobile, city, delivery area (from `getShippingZones`), address and optional email.
- After a successful order, show a thank-you page with the order number and "We'll call you to confirm".
- Keep "Sign in" as an option, not a requirement.

## 2. WhatsApp order button

`GET /api/products/:productId/whatsapp-order?variantId=<optional>&quantity=<optional>` (no login, limit 60 a minute)

```json
{ "success": true, "data": { "enabled": true, "url": "https://wa.me/92300...?text=...", "message": "Assalamu alaikum! I would like to order from Edudeen: ..." } }
```

- The number comes from the admin homepage contact block (**Admin → Platform config → Home content → Contact → WhatsApp**). If that's empty, it falls back to the `WHATSAPP_ORDER_NUMBER` environment variable.
- With no number set, the response is `{ "enabled": false }`. Hide the button in that case.
- The message includes the product, quantity, price and a link back to the product, tagged `utm_source=whatsapp`.

**Suggested UI:** a green "Order on WhatsApp" button under "Buy Now" on every product page. It opens `data.url`.
