/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { escapeHtml } from '../notifications/templates/notification-email.template';
import { verifyUnsubscribeToken } from './unsubscribe-token.util';

const APP_NAME = process.env.APP_NAME || 'Edudeen';

function page(message: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(APP_NAME)} e-mail alerts</title>
<style>body{font-family:'Segoe UI',Tahoma,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f4f6f9;color:#1a2433}.card{background:#fff;border-radius:12px;padding:36px;box-shadow:0 2px 6px rgba(0,0,0,.08);text-align:center;max-width:440px;margin:16px}h1{font-size:20px;margin:0 0 10px}p{margin:0;line-height:1.55;color:#4a5566}</style></head>
<body><div class="card"><h1>${escapeHtml(APP_NAME)}</h1><p>${message}</p></div></body></html>`;
}

@Injectable()
export class EmailAlertsPublicService {
  constructor(private readonly db: DatabaseService) {}

  /** Turns OFF search / new-arrival / digest e-mails for one account. Idempotent; account e-mails (orders, OTP) are untouched. */
  async unsubscribe(token: string): Promise<string> {
    const t = verifyUnsubscribeToken(token);
    if (!t) return page('This unsubscribe link is not valid. You can switch these e-mails off any time in Account &rarr; Notifications.');
    await this.db.repositories.notificationPreferenceModel.updateOne(
      { userId: t.userId },
      { $set: { 'prefs.emailAlerts': false }, $setOnInsert: { role: t.role } },
      { upsert: true },
    );
    return page("You've been unsubscribed from search, new-arrival and weekly e-mails. You will still get order and account e-mails. You can turn these back on any time in Account &rarr; Notifications.");
  }
}
