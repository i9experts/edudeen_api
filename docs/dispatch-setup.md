# Dispatch: new-order alarm, accept, ready time, Dispatch board

## What happens to a new order

1. When an order is placed (cash on delivery) or paid (card, or a bank transfer once it is confirmed), every
   physical package gets a **dispatch job** (`dispatch_jobs` collection; one per order + package). The order
   document itself is not changed.
2. The seller is alerted:
   - **in the seller dashboard**, a full-screen "New order" card with a looping alarm, vibration and a
     blinking tab title, until someone taps **Accept** or **Can't fulfil**;
   - **by push notification** on every phone or browser where they turned alerts on. Urgent pushes stay on
     screen until tapped.
3. **Accept** asks when the order will be ready: 15, 30 or 45 minutes, 1 or 2 hours, tomorrow 10:00 (Pakistan
   time) or a custom time within 7 days. For stores where Edudeen ships, a ready time is required; stores that
   ship themselves may accept without one. The ready time can be moved 3 times by the seller; admins can always
   move it.
4. The seller taps **Order ready** on the Orders page ("Orders to prepare"). For Edudeen-shipped packages the
   dispatch team is told the order is ready for pickup. Phase 2 (riders) marks it **picked up**; until then a
   courier booking or marking the package shipped closes the job automatically.
5. **Can't fulfil** (out of stock, shop closed, price problem, other + note) alerts the team at once.

## Escalation (every minute, safe on several servers)

| When | Who is told |
|---|---|
| Not accepted after **5 min** | The seller again (push + bell) |
| Not accepted after **10 min** | The store's account managers, the owner, and staff with `dispatch.manage`: bell, push and email, with a "Call seller" button on the Dispatch board |
| **15 min** past the ready time and not ready | The same team |

The minutes are editable in **Super admin → Sellers → Dispatch board → Alert times**. Each alert is sent once per
order (the job records when it was sent).

The same minute job also creates jobs that were missed (for example bank transfers confirmed later) and closes
jobs whose package was cancelled or shipped another way.

## Who can do what

- **Sellers and their store team** (with the store's "orders" right) accept, set ready times and mark ready for
  their own store. Admin manage-as-seller sessions work too and are logged under the team member.
- **Super admin → Sellers → Dispatch board**: the owner and staff with `dispatch.view` see every store;
  `dispatch.manage` can also act ("Accept for seller", "Mark ready", "Can't fulfil") and change alert times. Staff
  who only run assigned stores (`stores.operate`) see and act on those stores. New role template: **Dispatcher**.

## Turning on push notifications (Firebase, free)

Without this, the alarm still rings while the seller has Edudeen open, but phones get nothing when the app is in
the background.

### 1. Create the Firebase project

1. Go to <https://console.firebase.google.com>, click **Add project**, name it (for example "Edudeen"). Google
   Analytics is not needed.
2. In the project, open **Project settings** (gear icon) → **General** → **Your apps** → **Add app** → **Web**
   (`</>`). Name it "Edudeen web". You do not need Firebase Hosting.
3. Copy the values it shows (`apiKey`, `authDomain`, `projectId`, `messagingSenderId`, `appId`).
4. Open **Project settings → Cloud Messaging** → **Web configuration** → **Web Push certificates** →
   **Generate key pair**. Copy the key (this is the VAPID key).

### 2. Backend (Railway → edudeen_api → Variables)

1. **Project settings → Service accounts → Generate new private key**. A JSON file downloads.
2. Base64-encode the whole file (on a computer: `base64 -w0 key.json` on Linux, `base64 -i key.json` on a Mac, or
   any online "file to base64" tool you trust) and set:
   - `FIREBASE_SERVICE_ACCOUNT` = that base64 text
3. Redeploy. The startup log should no longer say `FIREBASE_SERVICE_ACCOUNT not set`.

### 3. Website (Vercel → edudeen_web → Settings → Environment Variables)

The website is built on Vercel, so these go there (Production and Preview), then **redeploy** the website:

| Variable | Value |
|---|---|
| `VITE_FIREBASE_API_KEY` | `apiKey` |
| `VITE_FIREBASE_AUTH_DOMAIN` | `authDomain` |
| `VITE_FIREBASE_PROJECT_ID` | `projectId` |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | `messagingSenderId` |
| `VITE_FIREBASE_APP_ID` | `appId` |
| `VITE_FIREBASE_VAPID_KEY` | the Web Push key pair from step 1.4 |

These are public web settings (not secrets); the service account in step 2 is the secret one.

## How sellers set it up on their phone

1. Open **edudeen.com** in **Chrome** (Android) or **Safari** (iPhone, iOS 16.4 or newer) and sign in to the
   seller dashboard.
2. Add it to the home screen: Chrome menu → **Install app** / **Add to Home screen**; Safari → Share →
   **Add to Home Screen**. On iPhone, push only works from the home-screen app, not from a Safari tab.
3. Open it from the home screen and tap **Turn on alerts** (bottom-right card), then **Allow** notifications.
   The phone beeps once to confirm.
4. Keep notifications and sound on for the app in the phone's settings, and turn off battery saving for it if
   alerts arrive late.

The installed app has shortcuts (long-press the icon) to **Seller orders** and **Seller dashboard**.

## Limits of a web app (until the native app)

- **Locked phone or app closed:** the phone shows the push notification with its normal notification sound
  **once** (vibrating on Android); it stays on screen until tapped. The continuous alarm rings only while Edudeen
  is open (in the foreground or a background tab on a computer).
- **After a reload** the browser needs one tap before it can play sound again; the dashboard shows "Turn alarm
  on" for that.
- **iPhone:** web push needs iOS 16.4+ and the app added to the home screen.
- Escalation to the account manager after 10 minutes covers the cases where the seller doesn't hear it.

## Riders and couriers (Phase 2)

**Adding a rider.** Admin → Riders → Add rider (needs `riders.manage`). This creates a team account with the fixed
**Rider** role (only `rider.app`) and a rider profile (phone, CNIC stored encrypted, vehicle, city/zone). The rider
gets the usual team invite email, sets a password, and signs in on the team sign-in page: a rider-only account is
sent straight to **/rider** (the Rider app; "Add to home screen" installs it) and can never open the admin panel.

**Assigning a pickup.** On the Dispatch board, an Edudeen-shipped order that the seller has accepted shows
**Assign pickup**: choose a rider (same city, available, fewest open jobs first; each shows their open jobs) or a
courier (TCS / Leopards / PostEx, booked through the same courier integration the seller's "Book courier" uses).
The rider gets an urgent push and their phone rings in the Rider app until they accept. A rider can be removed or
replaced (with a reason, which the rider sees) until they have the parcel; a booked courier cannot be swapped here.

**Rider steps.** Accept (or decline with a reason: the job goes back to the board and the team is alerted) → going
to the seller → at the seller → **picked up** (the 4-digit pickup code the seller sees on their Orders page, or a
photo of the parcel; this marks the package *shipped* with carrier "Edudeen rider") → out for delivery →
**delivered** (who received it and/or a photo, optional signature, and the cash taken for COD; this marks the package
*delivered*, and a matching COD amount marks it paid) or **could not deliver** (recorded with the admin
failed-delivery action; retry or return to the seller). Every step keeps a timestamp and, when the phone allows,
a location (shown as a Maps link on the board). Buyers see the steps on their order page with the rider's first
name only. A cancelled order is taken off the rider's list by the minute job.

**Cash.** Each rider has a cash wallet (Riders page and the Cash tab of the Rider app). COD collected adds to it;
cash handed in at the office and adjustments (cash short / over) are recorded by dispatch staff and approved by
someone else with `accounting.approve`. Postings: `docs/accounting-posting-rules.md` section 14.

**Not covered yet:** the test-sales purge script does not clear `dispatch_jobs`, `rider_wallet_entries` or the
`rider_*` journals. Delivery photos use the public upload (unguessable link), like other order images.
