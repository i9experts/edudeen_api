# Accounting: automatic posting rules

The company books (`src/accounting`) are a double-entry ledger in **PKR**. Fiscal year: **July–June**
(label `2026-27`). The books start on **1 July 2026**. Opening balances are one journal dated that day.

The posting engine (`src/accounting/posting/`) reads platform records and writes **one journal per
source record**. A unique index on `journal.source.type + source.id` guarantees a record is never
posted twice, even with several API instances or a re-run backfill.

- **Pure rules:** in `posting.rules.ts`.
- **Runner:** `posting.service.ts`.
- **Accounts:** all codes come from `POSTING_ACCOUNTS` in `accounting.constants.ts`.

## When it runs

- **Schedule:** every 15 minutes (`AccountingJobs.post`), plus **Run now** and **Backfill from a
  date** in Accounting → Posting status.
- **Locking:** a Redis lock prevents overlapping runs; if Redis is down it runs anyway, because the
  unique index makes that safe.
- **Watermarks:** each source keeps its own watermark.
  - Records that never change after creation (seller transactions, add-ons) are scanned by `createdAt`.
  - Records whose state changes later (payouts, plan invoices, Premium payments) are scanned by
    `updatedAt`.
  - A backfill never moves a watermark backwards.
- **Skips and errors:** a record that produces no journal is marked `skipped` with a reason. A record
  that fails (usually a missing exchange rate) is marked `error` and retried on every run, up to 50
  times.
- **Nothing before the books start** (1 July 2026) is posted. Those amounts belong in the opening
  balances.

## Currency

- Every line stores the source **currency**, the **original amount** and the **rate** used (PKR per
  1 unit).
- The rate is the `exchange_rates` row in effect on the record's date: latest non-rejected
  `effectiveFrom ≤ date`.
- If no earlier rate exists, the earliest known rate is used and the journal is flagged.
- Lines are converted at one rate, and any paisa rounding gap is absorbed by the largest line of the
  lighter side, so each journal balances exactly.

## Closed months

- An automatic journal dated in a closed month is posted on the first day of the next open month,
  with a flag naming the original date.
- Manual entries are refused instead.

## Sources and journals

### 1. Seller ledger transactions (`transactions`, source `seller_tx`)

The seller's own balance ledger. **Seller payables (2000)** is the control account, with the seller
(store id) as the party.

| Transaction | Journal |
|---|---|
| `sale` (buyer paid Edudeen) | Dr clearing (by payment rail, see below) / Cr Seller payables — amount = sale + this store's shipping. Customer party on the clearing line. |
| `sale` with `collectedBy: 'seller'` (seller kept the cash) | **skipped**: no money reached Edudeen; the commission comes from the fee entry |
| `fee` | Dr Seller payables / Cr Marketplace commission (4000) or **Managed-store MOU commission (4010)** when the sale used the MOU rate (`feeRateSource = managed_mou`, else the store's current type) / Cr Card processing fees charged (4020) |
| `platform_subsidy` (normal sale) | Dr Platform subsidies (5100) / Cr clearing: the sale already includes the sponsored part, and the buyer paid less |
| `platform_subsidy` (cash or COD-commission order, `creditedToWallet`) | Dr Platform subsidies / Cr Seller payables |
| `refund` | Dr Seller payables / Cr clearing of the order's rail (customer party) |
| `refund` on a cash order returned by the seller (`walletDebit: 0`) | **skipped** |
| `payout` (request) | Dr Seller payables / Cr Seller payouts in transit (2010) |
| `adjustment` `shippingCredit` | **skipped**: already in the sale |
| `adjustment` COD commission reversal | Dr commission (4000/4010) / Cr Seller payables |
| `adjustment` on a payout (rejected/failed) | Dr Payouts in transit / Cr Seller payables |
| other `adjustment` (manual) | credit to the seller: Dr Seller adjustments (5110) / Cr Seller payables; debit: the reverse |
| any `failed` transaction | **skipped** |

**Payment rail → clearing account.** The rail is read from the order's `fee` transaction, falling
back to the sale.

| Rail | Account |
|---|---|
| `stripe` / `card` | Stripe clearing (1100) |
| `cash_on_delivery` (collected by the courier for Edudeen) | COD receivable from couriers (1110) |
| `bank_transfer`, `manual`, JazzCash, Easypaisa | Bank — main (1010) |
| anything else | Payment gateway clearing (1120) |

### 2. Payouts paid (`payouts` with status `completed`, source `payout_completed`)

Dr Seller payouts in transit / Cr Bank — main (1010).

Together with the `payout` transaction this gives the following, and a rejected payout returns the
amount to the seller instead:

1. Request: seller payable → in transit.
2. Paid: in transit → bank.

### 3. Seller platform plan invoices (`platformplaninvoices`)

- **Paid** (`platform_plan_invoice`): Dr Stripe clearing (card) or the rail's account / Cr Platform plan
  subscriptions (4100). USD. Subscriber party = store.
- **Refunded** (`platform_plan_refund`): posts only the **new** refunded amount since the last refund
  journal, so a partial then a full refund post two entries. The source id carries the cumulative
  refunded cents.

### 4. Platform add-ons (`platformaddonpurchases`, source `addon_purchase`)

Charged on card at purchase: Dr Stripe clearing / Cr Platform add-ons (4110).

### 5. Premium membership payments (`premiumpayments` approved, source `premium_payment`)

Bank transfer approved by an admin: Dr Bank — main / Cr Premium memberships (4200).

- The recorded PKR amount (`amountPKR`) is used when present, otherwise USD converted.
- Subscriber party = the buyer.

### 6. Fixed assets (`depreciation`, `asset_purchase`, `asset_disposal`)

- **Depreciation:** straight line, monthly. One journal per asset per finished month: Dr Depreciation
  (6400) / Cr Accumulated depreciation (1590).
  - It starts the month after purchase, but never before July 2026.
  - The last month absorbs rounding.
  - It stops at the salvage value.
- **Assets bought before the books start** go into the opening balances at cost, with accumulated
  depreciation to date.
- **Purchase** (optional, when the asset is added): Dr the asset account / Cr the chosen bank or
  payable account.
- **Disposal:** Dr Accumulated depreciation, Dr proceeds account / Cr asset cost. A gain goes to Other
  income (4800), a loss to Miscellaneous (6900).

### 7. Opening balances and reversals

- **Opening balances:** entered lines, with the difference to Opening balance equity (3900). Prepared,
  then approved. Only one can ever be posted (source `opening_balance:2026-07-01`).
- **Reversals:** the mirror image of a posted entry, posted by an approver (source `reversal:<id>`).
  Each entry can be reversed once.

### 8. Payroll (Phase B)

Phase B calls `AccountingService.postJournal({ source: { type: 'payroll', id } , kind: 'auto', … })`.

### 9. Stripe settlements (`stripe_btx`, `stripe_fees`)

A daily job (02:41 UTC) and **Accounting → Stripe settlements → Sync now** read the **platform
account's** Stripe balance transactions (read-only API calls) into `acct_stripe_btx`, then post them.
Each balance transaction posts at most once (source `stripe_btx:<txn id>`); re-runs and the 2-day
overlap of each read are harmless.

**What is NOT posted again (already in the books from another source):** the gross of a card payment
or refund for a marketplace order (seller ledger), a platform plan invoice, or an add-on. Those rows
are marked `skipped` with the reason. Matching uses our own records: the PaymentIntent on
`paymenttransactions`, `providerChargeId` on plan invoices / payment attempts / add-ons.

| Balance transaction | Journal |
|---|---|
| `payout` (Stripe → bank) | Dr Stripe payout bank account (Accounting settings, default 1010) / Cr Stripe clearing (1100) |
| `payout_failure`, `payout_cancel` | the reverse |
| `charge` / `payment` of a **Connect destination charge** | Dr Stripe clearing (gross) / Cr Stripe Connect seller funds in transit (2030, seller party) / Cr commission (4000, or 4010 for a managed store) = application fee |
| `transfer` (to the connected seller) | Dr 2030 / Cr Stripe clearing; `transfer_refund` / `_cancel` / `_failure` the reverse |
| Connect `refund` | Dr 2030 (seller share) + Dr commission (fee share, pro rata) / Cr Stripe clearing |
| `application_fee` / `_refund` | skipped when it belongs to a destination charge already split above; otherwise commission vs clearing |
| `charge` with PaymentIntent metadata `promotionRequestId` | Dr clearing / Cr Promoted placements (4120); refunds reverse |
| gift card purchase whose card was issued (PaymentIntent = the card's `issue` movement) | **skipped**: booked from the gift card (section 12) |
| gift card purchase paid but **no card issued** (`purpose: gift_card_purchase`, no `issue` movement) | Dr clearing / Cr **Suspense (1990)**: issue the card or refund the buyer, then reclassify |
| refund of a gift card purchase | Dr Suspense / Cr clearing: disable the card if it still has a balance, then reclassify against 2410 |
| any other card payment we can't match | Dr clearing / Cr **Suspense (1990)** |
| `adjustment` with reporting category `dispute` | Dr Chargebacks & dispute losses (5130) / Cr clearing; `dispute_reversal` the reverse |
| `stripe_fee`, `stripe_fx_fee`, `tax_fee` | Dr Payment gateway fees (5000) / Cr clearing |
| `refund_failure` | Dr clearing / Cr Buyer refunds payable (2020) |
| `topup` / `topup_reversal` | clearing vs the payout bank account |
| `reserved_funds`, `reserve_transaction`, minimum-balance holds | skipped (money stays Edudeen's inside Stripe) |
| anything else | clearing vs Suspense, flagged for review |

**Fees:** the `fee` of every balance transaction (card payments, refunds, payouts) is summed per UTC
day and currency into **one** journal once the day is over: Dr Payment gateway fees (5000) / Cr Stripe
clearing (source `stripe_fees:<YYYY-MM-DD>:<CUR>`).

**Currency:** lines are in the Stripe balance currency (usually USD) and converted to PKR at that day's
rate like every other source.

**Connect check (Phase A).** Orders settled through a seller's own Stripe account
(`settledViaConnect`) never write seller-ledger transactions, so Phase A posted **nothing** for them —
no gross was wrongly booked and no repair of earlier journals is needed. Their application fee was
missing from income; it is now booked from the destination charge above. Connect direct charges are
off unless `STRIPE_CONNECT_DIRECT_CHARGES=true`.

**Reconciliation** (same screen) compares the Stripe clearing balance per original currency with
Stripe's available + pending balance. Expected differences: card payments for orders not yet
completed (Stripe has the money; the sale posts when the order completes), FX rounding between the
sale date and the payout date, and items waiting in Suspense. The screen lists errors, unmatched
receipts, gift card payments with no card issued, and adjustments to review.

### 10. COD remittances (`cod_remittance`)

**Accounting → COD remittances.** Finance uploads a courier statement (CSV or .xlsx; columns found by
name with TCS / Leopards / PostEx presets and editable) or types parcels in. Each parcel is matched by
tracking number (spaces and case ignored) to `sellerOrders.shipment.trackingNumber` /
`tracking.trackingNumber`:

| Status | Meaning |
|---|---|
| matched | our parcel, collected within Rs 1 of the booked COD amount |
| short / over | our parcel, collected less / more than booked |
| unknown | no Edudeen shipment with that number |
| duplicate | already in another approved remittance, or twice in this statement (blocks approval) |

The remittance is prepared, submitted and approved by someone else (owner exempt). Approval claims every
known parcel in `acct_cod_items` (unique tracking number, so a parcel can never be remitted twice) and
posts one journal dated the remittance date:

- Dr bank / cash account chosen (net received)
- Dr Courier & shipping expense (5010) = charges on the lines
- Dr other deductions account (default Miscellaneous 6900)
- Cr COD receivable from couriers (1110) per parcel = amount collected, **customer party**, so each
  buyer's ledger shows their parcel cleared; a short parcel leaves the shortfall in 1110 for follow-up
- Cr Suspense (1990) for unknown parcels
- the difference between net received and (collected − charges − deductions) to Suspense

**Outstanding COD** (Accounting → COD remittances, and on the finance dashboard when anything is older
than 15 days): delivered or completed COD packages collected by Edudeen's courier
(`codCollector = platform`, else `fulfillmentMode`) since the books start, not claimed by an approved
remittance, aged 0–7 / 8–15 / 16–30 / 30+ days since delivery. Parcels whose last courier event is
`returned` carry no cash and are left out. Amounts are the booked COD in PKR (converted at the order
date for other currencies).

### 11. Tax & EOBI payments (`statutory_payment`)

Edudeen cannot pay FBR or EOBI itself (no API): finance pays through the bank with a PSID or challan and records
the CPR in Payroll → Tax & EOBI payments (`src/statutory/`).

- **Statements are generated** for every approved payroll run, one per authority with something owed, from the
  same payslip lines the accrual journal was built from:
  - FBR income tax on salaries → 2220, per employee (taxable income, tax deducted);
  - FBR withholding on contractors → 2210, per contractor (pay excluding claims, tax withheld);
  - EOBI → 2230, per employee (employee + employer share, wage base);
  - provident fund → 2240.

  A job every 20 minutes (and opening the page) creates them; a unique index on run + authority makes it
  idempotent. Each statement stores what the run's accrual journal credited to its account and shows any
  difference.
- **Manual statements** (e.g. tax withheld from vendors) can be added on any active liability account.
- **Due date:** day N of the following month per authority (Accounting settings, default 15th). Defaults only:
  finance checks current FBR / EOBI rules. Reminders to the finance-pack recipients 5 days before and when
  overdue, each once per statement.
- **Payment:** recorded with PSID, CPR / challan number, date, bank and the receipt, then approved by someone
  else (owner exempt). Approval posts Dr liability / Cr bank, plus Dr Penalties & fines (6910) / Cr bank for
  any late-payment penalty. Partial payments are allowed. Source id `statement:payment`.
- **No party on these lines:** payroll accrues the liabilities as one total per run, so a per-employee party
  on the payment would unbalance the employee ledgers. The statement keeps the per-person detail.

### 12. Gift cards (`gift_card_tx`, `gift_card_breakage`) and loyalty points

**Who issues and who funds (from the code, `src/gift-cards`, `src/loyalty`, `src/checkout`, `src/payment`):**

- A gift card belongs to **one store** and is spent only there, in the store's currency.
- **Bought** cards (`issuedBy: 'purchase'`): the buyer pays by card through a PaymentIntent on **Edudeen's own
  Stripe account** (no Connect transfer), so Edudeen holds the money. No seller ledger entry is written.
- **Seller-issued** cards (`issuedBy: 'manual'`): free goodwill credit, no money anywhere.
- **Spending a card at checkout** works like a store discount: the item prices drop by the card amount, and the
  store's sale credit (`settlementAmount`) is the price **after** the card. The buyer's card payment and the
  seller-ledger `sale` therefore already exclude the gift card part, so the Phase A sale rule (clearing = what
  the payment rail received) is right and **no earlier journal needs repair**.
- **Loyalty points and reward vouchers** are per store: a reward voucher is a store coupon that lowers the
  store's own sale credit. No money passes through Edudeen, so nothing is posted.

**Journals** (source = the gift card movement or the card; card currency; dated the movement / expiry day):

| Event | Journal |
|---|---|
| bought card issued (`issue`) | Dr Stripe clearing (1100) / Cr **Gift cards outstanding (2410)**, buyer (customer) party |
| card spent at checkout (`redeem`, the amount actually taken) | Dr 2410 / Cr **Gift card redemptions owed to sellers (2420)**, seller party |
| balance put back after a cancel / refund / return (`refund`) | Dr 2420 / Cr 2410 |
| bought card expired with a balance (once per card, from the expiry date) | Dr 2410 / Cr **Gift card breakage (4400)** |
| anything on a seller-issued card | skipped |

**Seller credit for the gift card part (automatic).** When a package completes (the same moment and call sites
as its normal sale credit: `OrdersService` status change to completed, COD mark-paid per order and per package,
manual bank-transfer approval), `FinanceService.creditGiftCardForPackage` credits the store the **paid** gift card
part of that package, in its settlement currency:

- **Amount:** the package lines' `giftCardDiscountUSD` (order currency, converted with the order's FX snapshots),
  capped by what this checkout still has taken from the card at this store (redeemed − restored − what other
  orders of the same checkout already hold as credit). Seller-issued cards never credit.
- **Commission:** the store's normal rule or MOU rate, as if paid by card: commission on (sale + gift card part)
  minus commission on the sale alone, so fixed per-item fees are never charged twice and a fully gift-card-paid
  package pays its whole commission here. **No card processing fee** (nothing is charged at checkout).
- **Seller ledger:** a `sale` row (`referenceType: 'gift_card'`, `metadata.giftCard`, status `pending`, cleared by
  the normal clearing job after the order's rail clearing days) and a `fee` row. One credit per (order, store):
  `metadata.giftCardCreditKey` has a unique index. Also credited on **Connect-settled** packages (the card money
  sits with Edudeen, not on the seller's Connect account) and on fully gift-card-paid (`free`) packages.
- **Reversal:** when a cancel / refund / return puts gift card value back on the card
  (`PaymentService.restoreGiftCardForItems`) after the credit, `reverseGiftCardCredit` takes back the same share:
  a `refund` row of the net, with the matching fee returned (`metadata.grossReversed`, `feeReturned`), at most
  once per restore reference (`metadata.giftCardReversalKey`, unique) and never more than is still credited.
- **Failures** never block the order: an alert (`gift_card_credit_failed`) is logged and the package appears on
  **Accounting → Gift card settlements**.

| Seller-ledger row | Journal |
|---|---|
| gift card `sale` credit | Dr **2420** / Cr Seller payables (2000), seller party. No clearing account: no buyer money moves now |
| its `fee` | Dr Seller payables / Cr Marketplace commission (4000) or MOU commission (4010) by `feeRateSource` |
| gift card `refund` (reversal) | Dr Seller payables (net) + Dr commission (fee returned) / Cr 2420 (gross part) |

Over a card's life 2420 nets to zero for every credited redemption: redeem Cr 2420, credit Dr 2420, restore Dr
2420, reversal Cr 2420. What stays on 2420 is gift card value spent but not yet credited (packages not completed,
or orders from before automatic crediting).

**Past orders (since 1 July 2026, before this went live): no automatic retro credit.** **Accounting → Gift card
settlements** lists completed packages paid with a bought card whose gift card part was never credited, per store
with gross / fee / net; an approver (`accounting.approve`, or the owner) credits all or selected stores with the
same idempotent credit (activity log `gift_card_settlements_applied`). The finance dashboard shows the 2420
balance as "gift card payments not yet credited to sellers".

**Stripe:** the purchase receipt is booked from the card, so the Stripe sync skips it (section 9). Receipts the
sync had already put in Suspense before this rule: **Stripe settlements → Gift card receipts in Suspense** (Check is a dry run
first, approver only) reverses each such Suspense entry; payments with no card behind them stay in Suspense.

**FX:** a card in PKR bought with a USD charge books clearing at the card value; the difference to the USD
actually settled stays in Stripe clearing (same as marketplace sales).

**Reports (Accounting → Reports):**

- **Gift card liability:** per currency, what the cards say is unspent vs what 2410 holds apart from the
  opening balance (the books should hold, per bought card, its balance now minus its balance on 1 July 2026). Any
  difference shows here and on the finance dashboard. Cards bought **before 1 July 2026** show a suggested
  opening balance: enter it on 2410 in the opening balances. Also: aging by purchase date, what each store is
  still owed for gift card value not yet credited (2420), seller-issued cards (information), and the unspent cards with masked codes.
- **Loyalty points:** points and active reward vouchers per store with an estimated value (best active
  fixed-discount reward). Information only: store-funded, never in Edudeen's books.

**Edge cases:** a balance put back on a card after its breakage was booked re-opens 2410 for that card (shows as
a reconciliation difference); disabled cards still count as owed to the holder until refunded or expired.

### 13. Shipping Edudeen keeps (`platform_shipping`) and courier invoices (`courier_invoice`)

**Who keeps the buyer's shipping today** (from `FinanceService.shippingCreditFor`):

| Package | Seller credited the shipping? | Who has the money |
|---|---|---|
| Seller ships, buyer paid by card / bank transfer | Yes (`shippingCredit`, inside the `sale` entry) | Seller, via the payable |
| Seller ships, cash on delivery by the seller's rider | No | Seller (never reached Edudeen) |
| Edudeen ships (`fulfillmentMode = platform`), any rail | **No** | **Edudeen** |
| Cash on delivery by Edudeen's courier (`codCollector = platform`) | **No** | **Edudeen** (the courier keeps the delivery charge for it) |

So sellers are **not** over-credited. Before this section the shipping Edudeen keeps was never booked at all: the
`sale` entry only carries `shippingCredit`, which is 0 for these packages.

**Shipping income.** A package whose shipping Edudeen keeps posts one journal when it is **delivered** (or
completed), dated `deliveredAt` (else `paidAt`, else the order's last update). Source id `<orderId>:<sellerOrderId>`.

- Dr the order's payment rail (the same account as its sale: Stripe clearing 1100, COD receivable 1110, bank 1010,
  or gateway clearing 1120) with the buyer as party / Cr **Shipping income (4300)**, store tagged.
- In the order currency, converted at that day's rate like every other auto entry.
- **Skipped:** digital packages, no shipping charged (free shipping), free orders, and packages paid through the
  seller's own Stripe account (Connect: the shipping was inside Edudeen's application fee, which section 9 books as
  commission).
- **Cancelled after it was booked** (`platform_shipping_reversal`): the cancellation refunds a fully cancelled
  package's shipping to the buyer, so the income is reversed. **Returns are not reversed**: a return refunds the
  items only, never the delivery charge.
- **Delivered before 1 July 2026:** not posted (opening balances).
- Scanned from orders by `updatedAt` every 15 minutes with the other sources (Posting status row
  `platform_shipping`); **Backfill from a date** covers it too.

**Free shipping / Edudeen-paid delivery** is not negative income: what the courier charges is an expense when its
cost is known (below).

**Courier invoices** (Accounting → Courier invoices), for **prepaid** parcels Edudeen booked (COD parcels' charges
come from COD remittances, section 10):

1. Upload the courier's invoice (CSV or .xlsx; tracking and charge columns found automatically for TCS, Leopards and
   PostEx, editable) or type the parcels in; enter the invoice total and any other charges (fuel surcharge, tax on the
   invoice).
2. Parcels are matched by tracking number: matched, unknown (not our parcel), or duplicate (charged on another
   approved invoice, or listed twice). Duplicates block approval.
3. Prepared by finance, approved by someone else (owner exempt). Approval claims each matched parcel in
   `acct_courier_invoice_items` (unique tracking number) and posts:
   - Dr Courier & shipping expense (5010) per parcel, store tagged; unknown parcels to Suspense (1990);
   - Dr other charges to their account (default 5010);
   - any gap between the invoice total and its lines to Suspense;
   - Cr **Courier payables (2110)** for the invoice total, courier as vendor party (`courier:<id>`).
4. **Paying it** is a second prepare → approve step: Dr Courier payables / Cr the bank or cash account (source
   `courier_invoice_payment:<invoice>:<n>`). Partial payments are allowed.

No cost is accrued at booking: the courier booking APIs return no charge (only the checkout quote, which is what the
buyer paid), so the cost is booked from the invoice.

**Shipping P&L** (Accounting → Reports → Shipping P&L): parcels Edudeen shipped, delivered in the range, by month
and courier: shipping income (the booked journal amount; estimated at the order's rate if not posted yet) against
courier cost (approved invoice lines + approved COD statement charges), margin on parcels with a known cost, and
parcels still without a cost, aged. The finance dashboard warns when parcels delivered more than 30 days ago have no
courier cost recorded.

**Found while building this (not changed):**
- Checkout takes a store package's type from its **first** item (`payment.service.ts`, `storeItems[0].type`). If
  that item is digital, the package is 'digital' with `shippingFee` 0 even when it also holds physical items, so any
  shipping charged for that store is attributed to no package: neither credited to the seller nor booked here.
  Worth checking whether such carts are charged shipping at all.
- `clearingAccountFor` maps `bank_transfer` / `manual` but not the order value `manual_bank_transfer`, so bank-transfer
  sales (and their shipping) land in Payment gateway clearing (1120) rather than Bank (1010).

### 14. Rider cash wallet (`rider_cod`, `rider_seller_payment`, `rider_handover`, `rider_adjustment`)

Edudeen's own riders (Dispatch → Riders) carry cash. **Cash with riders (1130)** is the control account, with the
rider (staff account id, party type `employee`) as the party, so each rider's ledger shows what they hold. One wallet
row (`rider_wallet_entries`) posts one journal; the source id is the wallet row's id.

| Wallet movement | When | Journal |
|---|---|---|
| `cod_collected` | at once, when the rider marks a COD parcel delivered and enters the cash taken | Dr Cash with riders (1130, rider) / Cr COD receivable (1110, **customer party**) — the sale journal (section 1) debited 1110 for COD orders, so this clears the buyer's parcel the same way a courier remittance does (section 10) |
| `seller_payment` (Phase 3: paying the seller in cash at pickup) | at once | Dr Seller payables (2000, seller) / Cr Cash with riders |
| `handover` | prepared by dispatch / riders staff, **approved by someone else** (owner exempt) with `accounting.approve` | Dr the bank / cash account chosen (default 1010) / Cr Cash with riders |
| `adjustment` cash short | prepared, then approved by someone else | Dr the account chosen (default Advances to staff 1300, rider party) / Cr Cash with riders |
| `adjustment` cash over | prepared, then approved by someone else | Dr Cash with riders / Cr the account chosen (default Other income 4800) |

- Amounts in another currency post at the FX rate of the entry date (Currency, above).
- A handover cannot exceed what the rider holds minus handovers already waiting.
- Approval posts first: if the books refuse (closed month, missing account) the handover stays pending with the reason.
- A COD collection whose journal fails is kept with its error and retried by the minute job.
- When the cash collected matches the COD due (within Rs 1) the package is marked paid through the normal
  "Mark paid" path; a short collection alerts the dispatch team and the order stays unpaid until someone checks.
- Rider-delivered parcels (carrier "Edudeen rider") are left out of **Outstanding COD** (section 10): they are
  cleared by `rider_cod`, not a courier remittance.

### 15. Paying the seller at pickup (`pickup_payment`, Dispatch Phase 3)

For a package Edudeen picks up, the team chooses how the seller is paid for the goods — their **share** = the
package's settlement amount − MOU / plan commission − card processing fee (+ shipping credit), computed by the same
rules as the sale credit (`FinanceService.pickupShareEstimate`). The store's default comes from its terms
(Stores → drawer → *Seller payment at pickup*; `pickup_credit_terms`); **`wallet` is today's behaviour** and is the
default for every store.

| Method | Seller is paid | Journal |
|---|---|---|
| `wallet` | by the wallet and payouts, as before | sections 1 and 5 (nothing new) |
| `credit` | later, by "Pay seller" (bank / office cash / online, partial allowed), due pickup + terms days (default 15) | `pickup_payment`: Dr Seller payables (2000, seller) / Cr the account chosen (default Bank — main 1010; office cash 1000) |
| `cash` (rider) | by the rider at pickup, who confirms it in the Rider app | `rider_seller_payment` (section 14): Dr 2000 (seller) / Cr Cash with riders 1130 |
| `bank_transfer` / `online` | at pickup, with a reference | `pickup_payment` as for credit |

**No double payment.** The sale credit (section 1, `seller_tx` sale: Cr 2000) still posts, so Seller payables holds
what Edudeen owes. For every method but `wallet`, the package's credit is taken **out of the wallet exactly once**:
`pickup_settlements.offsetApplied` is claimed by a conditional update inside the same Mongo transaction that writes a
wallet `adjustment` (−net) and closes the sale row (status `completed`, so the 7-day clearing never moves it to
*available*, and a payout can never include it). That happens either inside `recordSale` (settlement made before
the sale is credited — the usual case) or in `offsetPickupSettlement` (sale already credited). The wallet-side
`adjustment` rows carry `metadata.pickupSettlement` and **post nothing** (skip): the seller is still owed the amount,
now through the settlement, and the payment journal above reduces 2000. Per seller, 2000 = wallet + settlement
outstanding.

- Switching back to `wallet` (only while nothing is paid) or voiding reverses the offset once (wallet +net, no journal).
- Order cancelled / refunded before the sale was credited: what is owed becomes 0, anything paid shows as
  **overpaid** and is recovered by wallet deduction (wallet −X, no journal: 2000 is unchanged), or cash / bank
  received (Dr the account / Cr 2000). Refunded after the offset: the normal refund debit on the wallet carries it.
- Credit limit: assignment on credit over the store's limit is refused unless a dispatch manager / finance approver
  gives a reason (kept on the settlement). Aging buckets 0–7 / 8–15 / 16–30 / 30+ days since pickup; the Accounting
  dashboard alerts on overdue seller credit.
- Approvals: staff payments and recoveries above *auto-approve up to* (Seller credit → settings; default 0) wait for
  another person with `accounting.approve`; the owner posts directly. Cash by rider posts at once (the rider wallet
  handover is the control). A payment is claimed pending → posted before it posts, so it can never post twice;
  if the books refuse it goes back to pending with the reason.
- The gift-card part of a package (section 12) is credited to the wallet separately and stays in the wallet.
- Packages already settled by Stripe Connect can only use `wallet`.

## Year-end close

- **No closing entries.** Reports compute the year end:
  - **P&L:** income and expenses in the period.
  - **Balance sheet:** everything before the current fiscal year's start shows as **Retained
    earnings**. The current fiscal year's net profit shows as **Current year earnings** (3200, never
    posted to).
- **Closing a month** only locks it against new postings. Only the owner can reopen a month.

## Known gaps (post these by manual journal until automated)

- **Other gateways' settlements** (Payment gateway clearing 1120). Stripe and couriers are automated
  (sections 9 and 10).
- **Suspense (1990)** must be reviewed: unmatched card receipts, gift card payments with no card issued,
  gift card refunds, unknown COD parcels and statement differences land there for a manual reclassification.
- **Shipping on store packages whose first item is digital** (physical items after it): attributed to no package
  (section 13).
- **Gift cards bought before 1 July 2026:** their balance at that day must be entered on 2410 in the opening
  balances (the gift card report suggests the amount).
- **Gift card credits for packages completed before automatic crediting** are not credited by themselves: an
  approver credits them from Accounting → Gift card settlements (section 12).
- **Recurring add-on renewals:** only the first add-on charge has a record. Renewals charged later
  have none.
- **Stripe-billed Premium memberships** (`source: 'stripe'`): no payment rows exist to post from.
- **Buyer checkout taxes:** not modelled. Sales tax and withholding accounts are for manual
  journals.
- **Sales before 1 July 2026:** a refund or adjustment dated after the books start that relates to an
  earlier sale still posts. The seller-payable opening balance must include the earlier sale.
- **Seller deficits:** a seller who owes Edudeen shows as a **debit** balance on Seller payables
  (2000). Receivables aging lists receivable accounts only.
