# Legal pages: review checklist for the lawyer

Drafted 21 Dec 2026 from how Edudeen really works. Not reviewed by a lawyer yet. After review the final text can be pasted in Admin -> Platform Config -> Homepage/About/legal (each page is editable without a deploy) and the "Last updated" date changed.

| Page | Path | What it claims / depends on | Questions for the lawyer |
|---|---|---|---|
| Privacy Policy | /privacy-policy | Data collected (account, orders, payout details encrypted, KYC docs, devices, child profiles), providers (Stripe, Cloudinary/cloud storage, e-mail, couriers, AI features, Google/Facebook login), deletion rules (/delete-account), retention generic | Retention periods; PECA 2016 and any data protection law duties; overseas transfer wording; a named contact / data officer |
| Terms of Service | /terms-of-service | Marketplace role, payment methods (card, bank transfer, wallet, COD), digital licence, refunds summary, Premium, liability cap = order amount, governing law = Pakistan | Court / city for disputes; liability cap; consumer protection rules; electronic contract wording |
| Cookie Policy | /cookie-policy | Essential / preference / measurement cookies, third-party tools | Whether a consent banner is required |
| Seller Terms | /seller-terms | Fees set by Edudeen, clearing period, KYC before payout, payout holds, deductions, review of free-plan listings, dispatch time, COD handling, licence, store suspension, plan lapse | Fee/deduction wording, payout hold rights, tax duties of sellers, buyer-data use limits |
| Content Policy | /content-policy | Allowed/prohibited content, religious respect, quality standards, enforcement steps | Wording on religion/blasphemy; enforcement and appeal |
| Report a Violation | /report-violation | Report by e-mail, what to include, what happens next | Whether to name a designated agent; counter-notice process; response time promise |

## Facts the owner must supply (not in code)
Legal entity name and registered address, support / legal / careers e-mail, governing law city and courts, data retention period, copyright complaints contact.

## Things the text says that the platform must keep true
- Digital refunds only if never downloaded; physical after delivery (Returns policy).
- Platform fee is admin-set per sale; sellers complete KYC before first withdrawal.
- Free/trial plan listings are reviewed by admin before going live.
- Account deletion is blocked by open orders, active Premium, pending payouts or wallet balance.
