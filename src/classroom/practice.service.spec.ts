/* eslint-disable prettier/prettier */
import { NotFoundException } from '@nestjs/common';
import { PracticeService } from './practice.service';
import { cleanPractice } from './practice.util';

const practice = cleanPractice({
  questions: [
    { type: 'mcq', prompt: 'Q1', choices: ['A', 'B'], answerIndex: 1, explanation: 'why1' },
    { type: 'short', prompt: 'Q2', acceptedAnswers: ['Jupiter'] },
    { type: 'mcq', prompt: 'Q3', choices: ['X', 'Y'], answerIndex: 0, explanation: 'secret3' },
  ],
  previewCount: 2,
})!;
const [q1, q2, q3] = practice.questions;

function build(opts: { product?: any; owns?: boolean } = {}) {
  const product = opts.product === undefined
    ? { _id: 'p1', name: 'Pack', sellerId: 'seller1', status: 'active', isDelete: false, practice }
    : opts.product;
  const chain: any = { sort: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(product) };
  const productModel = { findOne: jest.fn().mockReturnValue(chain) };
  const orderModel = { findOne: jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(opts.owns ? { _id: 'o1' } : null) }) }) };
  const attemptModel: any = { create: jest.fn().mockResolvedValue({}), aggregate: jest.fn().mockResolvedValue([{ best: 80, attempts: 2 }]) };
  const svc = new PracticeService(attemptModel, { repositories: { productModel, orderModel } } as any);
  return { svc, attemptModel, orderModel };
}

describe('PracticeService access', () => {
  it('signed-out visitor gets the preview only, with no answers', async () => {
    const { svc, orderModel } = build();
    const r: any = (await svc.get('pack', null)).data;
    expect(r.access).toBe('preview');
    expect(r.total).toBe(3);
    expect(r.questions.map((q: any) => q.id)).toEqual([q1._id, q2._id]);
    expect(JSON.stringify(r)).not.toMatch(/answerIndex|acceptedAnswers|explanation|why1|Jupiter/);
    expect(orderModel.findOne).not.toHaveBeenCalled();
  });

  it('a buyer who owns it (paid or free claim: both are isPaid orders) gets everything', async () => {
    const { svc, orderModel } = build({ owns: true });
    const r: any = (await svc.get('pack', 'buyer1')).data;
    expect(r.access).toBe('full');
    expect(r.questions).toHaveLength(3);
    expect(r).toMatchObject({ bestPercent: 80, attempts: 2 });
    const filter = orderModel.findOne.mock.calls[0][0];
    expect(filter).toMatchObject({ userId: 'buyer1', isPaid: true, isDelete: false });
  });

  it('a signed-in non-owner is still preview', async () => {
    const { svc } = build({ owns: false });
    expect(((await svc.get('pack', 'buyer2')).data as any).access).toBe('preview');
  });

  it('previewCount 0 and not an owner = none, no questions', async () => {
    const { svc } = build({ product: { _id: 'p1', name: 'P', sellerId: 's', status: 'active', isDelete: false, practice: { ...practice, previewCount: 0 } } });
    const r: any = (await svc.get('pack', null)).data;
    expect(r.access).toBe('none');
    expect(r.questions).toEqual([]);
  });

  it('the seller sees all questions, no attempt stats', async () => {
    const { svc, attemptModel } = build();
    const r: any = (await svc.get('pack', 'seller1')).data;
    expect(r.access).toBe('full');
    expect(r.attempts).toBe(0);
    expect(attemptModel.aggregate).not.toHaveBeenCalled();
  });

  it('404: no practice, removed by admin, not live for a non-owner', async () => {
    await expect(build({ product: { _id: 'p', sellerId: 's', status: 'active', practice: null } }).svc.get('x', null)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ product: { _id: 'p', sellerId: 's', status: 'active', removedByAdmin: true, practice } }).svc.get('x', null)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ product: { _id: 'p', sellerId: 's', status: 'inactive', isDelete: false, practice } }).svc.get('x', null)).rejects.toBeInstanceOf(NotFoundException);
    await expect(build({ product: null }).svc.get('x', null)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('an owner keeps access after the seller deleted / deactivated the product', async () => {
    const { svc } = build({ owns: true, product: { _id: 'p1', name: 'P', sellerId: 's', status: 'inactive', isDelete: true, practice } });
    expect(((await svc.get('pack', 'buyer1')).data as any).access).toBe('full');
  });
});

describe('PracticeService submit', () => {
  it('owner: scores all, saves the attempt', async () => {
    const { svc, attemptModel } = build({ owns: true });
    const r: any = (await svc.submit('pack', 'buyer1', { [q1._id]: 1, [q2._id]: 'jupiter!', [q3._id]: 1 })).data;
    expect(r).toMatchObject({ correct: 2, total: 3, percent: 67, access: 'full', saved: true });
    expect(r.results.find((x: any) => x.id === q3._id)).toMatchObject({ correct: false, correctAnswer: 'X', explanation: 'secret3' });
    expect(attemptModel.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'buyer1', productId: 'p1', percent: 67, mode: 'full' }));
  });

  it('preview: scores only preview questions, leaks nothing about the rest, saves nothing', async () => {
    const { svc, attemptModel } = build();
    const r: any = (await svc.submit('pack', null, { [q1._id]: 1, [q2._id]: 'Jupiter', [q3._id]: 0 })).data;
    expect(r).toMatchObject({ total: 2, correct: 2, access: 'preview', saved: false });
    expect(r.results.map((x: any) => x.id)).toEqual([q1._id, q2._id]);
    expect(JSON.stringify(r)).not.toMatch(/secret3/);
    expect(attemptModel.create).not.toHaveBeenCalled();
  });

  it('the seller trying their own questions is not saved', async () => {
    const { svc, attemptModel } = build();
    const r: any = (await svc.submit('pack', 'seller1', {})).data;
    expect(r).toMatchObject({ access: 'full', saved: false, total: 3, correct: 0 });
    expect(attemptModel.create).not.toHaveBeenCalled();
  });

  it('junk answers count wrong and long text is cut', async () => {
    const { svc } = build({ owns: true });
    const r: any = (await svc.submit('pack', 'buyer1', { [q1._id]: { $ne: 1 }, [q2._id]: 'j'.repeat(5000) })).data;
    expect(r.correct).toBe(0);
    const bad: any = (await svc.submit('pack', 'buyer1', 'nope')).data;
    expect(bad.correct).toBe(0);
  });
});

describe('PracticeService match / order', () => {
  const mo = cleanPractice({
    questions: [
      { type: 'match', prompt: 'Match', pairs: [{ left: 'Cat', right: 'Meow' }, { left: 'Dog', right: 'Woof' }], explanation: 'secretM' },
      { type: 'order', prompt: 'Order', items: ['One', 'Two', 'Three'] },
    ],
    previewCount: 2,
  })!;
  const [m, o] = mo.questions;
  const product = { _id: 'p1', name: 'Pack', sellerId: 'seller1', status: 'active', isDelete: false, practice: mo };

  it('get() sends no pairs / correct order / explanation', async () => {
    const { svc } = build({ product });
    const r: any = (await svc.get('pack', null)).data;
    const json = JSON.stringify(r);
    expect(json).not.toMatch(/pairs|secretM|correctOrder|correctPairs/);
    expect(r.questions[0].lefts).toEqual(['Cat', 'Dog']);
    expect([...r.questions[1].items].sort()).toEqual(['One', 'Three', 'Two']);
    expect(r.questions[1].items).not.toEqual(['One', 'Two', 'Three']);
  });

  it('submit() accepts list answers, scores all-or-nothing, ignores junk lists', async () => {
    const { svc } = build({ product });
    const good: any = (await svc.submit('pack', null, { [m._id]: ['Meow', 'Woof'], [o._id]: ['One', 'Two', 'Three'] })).data;
    expect(good).toMatchObject({ correct: 2, total: 2 });
    const bad: any = (await svc.submit('pack', null, { [m._id]: ['Woof', 'Meow'], [o._id]: ['One', 5 as any, 'Three'] })).data;
    expect(bad.correct).toBe(0);
    expect(bad.results[0].correctPairs).toEqual([{ left: 'Cat', right: 'Meow' }, { left: 'Dog', right: 'Woof' }]);
  });
});