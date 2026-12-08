import 'reflect-metadata';
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- mock-heavy tests */
import { NotFoundException } from '@nestjs/common';
import { MessagingService } from './messaging.service';

const OID = (n: number) => `64f0c0ffee0c0ffee0c0ff${String(n).padStart(2, '0')}`;
const ME = OID(1), SELLER = OID(2), BUYER = OID(3);
const sel = (v: any) => ({ select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(v) })) });

function build(o: { sellers?: any[]; users?: any[]; blocks?: any[] } = {}) {
  const blockModel: any = {
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn(async (d: any) => ({ _id: OID(9), ...d })),
    find: jest.fn(() => ({ sort: jest.fn(() => ({ limit: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(o.blocks ?? []) })) })) })),
  };
  const convModel: any = { updateMany: jest.fn().mockResolvedValue({}) };
  const repos: any = {
    blockModel, conversationModel: convModel,
    sellerModel: { exists: jest.fn(async (q: any) => ((o.sellers ?? []).some((s) => s._id === q._id) ? { _id: q._id } : null)), find: jest.fn(() => sel(o.sellers ?? [])) },
    userModel: { exists: jest.fn(async (q: any) => ((o.users ?? []).some((s) => s._id === q._id) ? { _id: q._id } : null)), find: jest.fn(() => sel(o.users ?? [])) },
  };
  return { svc: new MessagingService({ repositories: repos } as any, {} as any, {} as any, {} as any), blockModel };
}

describe('blocking without a conversation', () => {
  it('blocks a seller by account id alone and infers the role', async () => {
    const { svc, blockModel } = build({ sellers: [{ _id: SELLER }] });
    await svc.blockUser(ME, 'user', { targetId: SELLER } as any);
    expect(blockModel.create).toHaveBeenCalledWith(expect.objectContaining({ blockerId: ME, targetId: SELLER, targetRole: 'seller' }));
  });

  it('blocks a buyer by id, and 404s on an unknown id', async () => {
    const { svc, blockModel } = build({ users: [{ _id: BUYER }] });
    await svc.blockUser(ME, 'seller', { targetId: BUYER } as any);
    expect(blockModel.create).toHaveBeenCalledWith(expect.objectContaining({ targetRole: 'user' }));
    await expect(svc.blockUser(ME, 'user', { targetId: OID(7) } as any)).rejects.toThrow(NotFoundException);
  });
});

describe('listBlocks', () => {
  it('returns targetId, targetRole, name, avatar, createdAt', async () => {
    const at = new Date();
    const { svc } = build({
      blocks: [{ targetId: SELLER, targetRole: 'seller', createdAt: at }, { targetId: BUYER, targetRole: 'user', createdAt: at }],
      sellers: [{ _id: SELLER, name: 'Bilal', profileImage: 'b.png' }], users: [],
    });
    const rows = await svc.listBlocks(ME);
    expect(rows).toEqual([
      { targetId: SELLER, targetRole: 'seller', name: 'Bilal', avatar: 'b.png', createdAt: at },
      { targetId: BUYER, targetRole: 'user', name: 'Deleted user', avatar: null, createdAt: at },
    ]);
  });
});
