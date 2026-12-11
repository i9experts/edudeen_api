/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { RatingService } from './rating.service';

const IMG = 'https://res.cloudinary.com/demo/image/upload/v1/a.jpg';
const VID = 'https://res.cloudinary.com/demo/video/upload/v1/clip.mp4';
const lean = (v: any) => ({ select: () => ({ lean: () => Promise.resolve(v) }) });

describe('RatingService - review photos and video', () => {
  const build = () => {
    const created: any[] = [];
    const updates: any[] = [];
    const r: any = {
      orderModel: { find: jest.fn().mockReturnValue(lean([{ isPaid: true, sellerOrders: [{ items: [{ productId: 'p1', type: 'digital', status: 'pending' }] }] }])) },
      productModel: { findOne: jest.fn().mockResolvedValue({ _id: 'p1', storeId: null }) },
      storeModel: { findById: jest.fn() },
      ratingModel: {
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation((d: any) => { created.push(d); return Promise.resolve(d); }),
        findByIdAndUpdate: jest.fn().mockImplementation((_id: any, u: any) => { updates.push(u); return Promise.resolve({}); }),
        findById: jest.fn().mockReturnValue({ lean: () => Promise.resolve({ _id: 'rv1', userId: 'u1', isDelete: false, comments: [] }) }),
      },
    };
    const svc: any = new RatingService({ repositories: r } as any, { awardReviewPoints: jest.fn() } as any);
    jest.spyOn(svc, 'recalcProductRating').mockResolvedValue(undefined);
    jest.spyOn(svc, 'recalcStoreRating').mockResolvedValue(undefined);
    jest.spyOn(svc, 'findReviewOrThrow').mockResolvedValue({ _id: 'rv1', userId: 'u1', productId: 'p1', comments: [] });
    return { svc, created, updates, r };
  };

  it('stores clean photos and the video on create', async () => {
    const { svc, created } = build();
    await svc.addReview('u1', { productId: 'p1', rating: 5, media: [IMG], video: { url: VID } });
    expect(created[0].media).toEqual([IMG]);
    expect(created[0].video.url).toBe(VID);
    expect(created[0].video.posterUrl).toContain('.jpg');
  });

  it('create without media keeps old behaviour (empty list, no video)', async () => {
    const { svc, created } = build();
    await svc.addReview('u1', { productId: 'p1', rating: 5 });
    expect(created[0].media).toEqual([]);
    expect(created[0].video).toBeNull();
  });

  it('rejects a foreign photo link on create (nothing saved)', async () => {
    const { svc, r } = build();
    await expect(svc.addReview('u1', { productId: 'p1', rating: 5, media: ['https://evil.example.com/x.jpg'] }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(r.ratingModel.create).not.toHaveBeenCalled();
  });

  it('rejects a bad video link on create', async () => {
    const { svc, r } = build();
    await expect(svc.addReview('u1', { productId: 'p1', rating: 5, video: { url: 'https://evil.example.com/v.mp4' } }))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(r.ratingModel.create).not.toHaveBeenCalled();
  });

  it('rejects more than 4 photos on create', async () => {
    const { svc } = build();
    const five = [0, 1, 2, 3, 4].map((i) => `https://res.cloudinary.com/demo/image/upload/v1/a${i}.jpg`);
    await expect(svc.addReview('u1', { productId: 'p1', rating: 5, media: five })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects bad media on edit and writes nothing', async () => {
    const { svc, updates } = build();
    await expect(svc.editReview('u1', 'rv1', { media: ['javascript:alert(1)'] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.editReview('u1', 'rv1', { video: { url: IMG } })).rejects.toBeInstanceOf(BadRequestException);
    expect(updates).toHaveLength(0);
  });

  it('edit can set and remove the video', async () => {
    const { svc, updates } = build();
    await svc.editReview('u1', 'rv1', { video: { url: VID } });
    expect(updates[0].$set.video.url).toBe(VID);
    await svc.editReview('u1', 'rv1', { video: null });
    expect(updates[1].$set.video).toBeNull();
  });
});
