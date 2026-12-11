/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- in-memory fakes for specs */
import { WalletService } from './wallet.service';

/**
 * In-memory stand-ins for the two wallet collections + the connection, faithful on the points the wallet relies on:
 * the guarded `$inc` (`balanceMinor >= amount`), upsert, the unique `refKey`, and all-or-nothing transactions.
 * Used by the wallet / payment specs only.
 */
export function makeWalletKit(audit: { log: jest.Mock } = { log: jest.fn(async () => true) }) {
  let wallets: any[] = [];
  let txns: any[] = [];
  let seq = 0;

  const matches = (doc: any, filter: any) =>
    Object.entries(filter).every(([k, v]: [string, any]) =>
      v && typeof v === 'object' && '$gte' in v ? doc[k] >= v.$gte : doc[k] === v,
    );
  const lean = (value: any) => ({ lean: async () => value });

  const walletModel: any = {
    find: jest.fn((f: any) => lean(wallets.filter((w) => matches(w, f)).map((w) => ({ ...w })))),
    findOne: jest.fn((f: any) => lean(wallets.find((w) => matches(w, f)) ? { ...wallets.find((w) => matches(w, f)) } : null)),
    findOneAndUpdate: jest.fn(async (f: any, u: any, o: any) => {
      let w = wallets.find((x) => matches(x, f));
      if (!w) {
        if (!o?.upsert) return null;
        w = { _id: `w${++seq}`, userId: f.userId, currency: f.currency, balanceMinor: 0 };
        wallets.push(w);
      }
      w.balanceMinor += u.$inc.balanceMinor;
      return { ...w };
    }),
  };
  const txnModel: any = {
    findOne: jest.fn((f: any) => lean(txns.find((t) => matches(t, f)) ?? null)),
    create: jest.fn(async (docs: any[]) => {
      for (const d of docs) {
        if (txns.some((t) => t.refKey === d.refKey)) throw Object.assign(new Error('E11000 duplicate key refKey'), { code: 11000 });
        txns.push({ _id: `t${++seq}`, createdAt: new Date(Date.now() + seq), ...d });
      }
      return docs;
    }),
    find: jest.fn((f: any) => ({
      sort: () => ({ skip: (s: number) => ({ limit: (l: number) => lean(txns.filter((t) => matches(t, f)).slice().reverse().slice(s, s + l)) }) }),
    })),
    countDocuments: jest.fn(async (f: any) => txns.filter((t) => matches(t, f)).length),
    updateOne: jest.fn(async (f: any, u: any) => { const t = txns.find((x) => matches(x, f)); if (t) Object.assign(t, u.$set); return {}; }),
  };
  // One transaction at a time; a throw restores both collections (like an aborted Mongo transaction).
  let chain: Promise<unknown> = Promise.resolve();
  const connection: any = {
    transaction: (fn: (s: any) => Promise<any>) => {
      const run = chain.then(async () => {
        const snap = [wallets.map((w) => ({ ...w })), txns.map((t) => ({ ...t }))] as const;
        try {
          return await fn({});
        } catch (e) {
          wallets = snap[0].map((w) => ({ ...w }));
          txns = snap[1].map((t) => ({ ...t }));
          throw e;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  const db: any = { repositories: { userModel: { findOne: jest.fn(() => ({ select: () => lean({ _id: 'u1' }) })) } } };
  const service = new WalletService(walletModel, txnModel, connection, audit as any, db);
  return {
    service, walletModel, txnModel, audit, db,
    get wallets() { return wallets; },
    get txns() { return txns; },
  };
}
