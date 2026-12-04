/* eslint-disable prettier/prettier */
import { Injectable, Logger } from '@nestjs/common';
import * as admin from 'firebase-admin';
import { DatabaseService } from 'src/database/databaseservice';

/**
 * Wraps firebase-admin messaging for the device-token-registry push model
 * (see NotificationsService/DeviceToken schema). Initialized lazily from
 * FIREBASE_SERVICE_ACCOUNT (base64-encoded service account JSON) so pushing
 * degrades to a no-op — instead of crashing boot — when that env var isn't
 * configured yet (matches this repo's "never let notifications break the
 * flow that triggered them" convention).
 */
@Injectable()
export class FirebaseAdminService {
  private readonly logger = new Logger(FirebaseAdminService.name);
  private messaging: admin.messaging.Messaging | null = null;

  constructor(private readonly databaseService: DatabaseService) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) {
      this.logger.warn('FIREBASE_SERVICE_ACCOUNT not set — push notifications are disabled');
      return;
    }
    try {
      const serviceAccount = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
      if (!admin.apps.length) {
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      }
      this.messaging = admin.messaging();
    } catch (err) {
      this.logger.error(`Failed to initialize firebase-admin: ${err?.message}`);
    }
  }

  /** Pushes to every device registered for this user, pruning tokens FCM reports as dead. */
  async sendToUser(
    userId: string,
    payload: { title: string; body: string; data?: Record<string, string> },
  ): Promise<void> {
    if (!this.messaging) return;

    const tokens = await this.databaseService.repositories.deviceTokenModel
      .find({ userId })
      .lean();
    if (!tokens.length) return;

    // FCM data values must be strings.
    const data = payload.data ? Object.fromEntries(Object.entries(payload.data).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])) : undefined;
    const urgent = data?.urgent === '1';
    const base = (process.env.WEB_APP_URL || 'https://edudeen.com').replace(/\/+$/, '');
    const link = data?.link && data.link.startsWith('/') ? `${base}${data.link}` : undefined;
    const message: admin.messaging.MulticastMessage = {
      tokens: tokens.map((t) => t.fcmToken),
      notification: { title: payload.title, body: payload.body },
      data,
      android: { priority: 'high', ...(urgent ? { notification: { sound: 'default', defaultVibrateTimings: true, tag: data?.tag } } : {}) },
      apns: { payload: { aps: { sound: 'default' } }, ...(urgent ? { headers: { 'apns-priority': '10' } } : {}) },
      // Web (installed seller app / admin browser): urgent alerts stay on screen until tapped (new orders, escalations).
      webpush: {
        headers: { Urgency: urgent ? 'high' : 'normal' },
        notification: { requireInteraction: urgent, ...(data?.tag ? { tag: data.tag, renotify: true } : {}), ...(urgent ? { vibrate: [400, 200, 400, 200, 400] } : {}), icon: '/icon-192.png', badge: '/icon-192.png' },
        ...(link ? { fcmOptions: { link } } : {}),
      },
    };

    try {
      const result = await this.messaging.sendEachForMulticast(message);
      const stale: string[] = [];
      result.responses.forEach((res, i) => {
        if (!res.success && res.error?.code === 'messaging/registration-token-not-registered') {
          stale.push(tokens[i].fcmToken);
        }
      });
      if (stale.length) {
        await this.databaseService.repositories.deviceTokenModel.deleteMany({
          fcmToken: { $in: stale },
        });
      }
    } catch (err) {
      this.logger.error(`Push send failed for user ${userId}: ${err?.message}`);
    }
  }
}
