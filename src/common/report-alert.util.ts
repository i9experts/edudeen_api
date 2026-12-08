/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import { sendMail } from './mailer.util';
import { escapeHtml } from '../notifications/templates/notification-email.template';

const logger = new Logger('ReportAlert');

export interface ReportAlertInfo {
  id?: string;
  targetType: string;
  targetId: string;
  reason: string;
  details?: string | null;
  reporterId: string;
  reporterRole: string;
  /** Human label of what was reported (listing name, seller name…), when known. */
  label?: string | null;
}

/**
 * Tells the moderators a new report landed in the `reports` collection. Mails ADMIN_REPORTS_EMAIL
 * (comma-separated allowed); does nothing when it is empty. Fire-and-forget: it never throws and must
 * never delay or fail the report itself.
 */
export function notifyAdminsOfReport(info: ReportAlertInfo): void {
  const to = (process.env.ADMIN_REPORTS_EMAIL || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!to.length) return;
  const row = (k: string, v: unknown) => `<tr><td style="padding:4px 12px 4px 0;color:#667085">${k}</td><td style="padding:4px 0"><b>${escapeHtml(v)}</b></td></tr>`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#101828">
    <p>A new <b>${escapeHtml(info.targetType)}</b> report is waiting for review.</p>
    <table>${row('Target', info.label ? `${info.label} (${info.targetId})` : info.targetId)}${row('Reason', info.reason)}${row('Details', info.details || '—')}${row('Reported by', `${info.reporterRole} ${info.reporterId}`)}${info.id ? row('Report id', info.id) : ''}</table>
    <p>Open the admin panel &rarr; Moderation to act on it.</p></div>`;
  for (const addr of to) {
    sendMail({ to: addr, subject: `New ${info.targetType} report: ${info.reason}`, html }).catch((err) =>
      logger.warn(`Report alert email failed: ${err?.message ?? err}`),
    );
  }
}
