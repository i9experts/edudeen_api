import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SellerReplyDto } from './seller-reply.dto';

const check = async (text: unknown) => {
  const dto = plainToInstance(SellerReplyDto, { text });
  return { errors: await validate(dto), dto };
};

describe('SellerReplyDto', () => {
  it('refuses a two-letter reply', async () => {
    expect((await check('ab')).errors).not.toHaveLength(0);
  });
  it('refuses spaces around a short reply (trimmed first)', async () => {
    expect((await check('   ab   ')).errors).not.toHaveLength(0);
  });
  it('refuses empty and non-string', async () => {
    expect((await check('')).errors).not.toHaveLength(0);
    expect((await check(123)).errors).not.toHaveLength(0);
  });
  it('accepts a real reply and trims it', async () => {
    const { errors, dto } = await check('  Thank you for the feedback.  ');
    expect(errors).toHaveLength(0);
    expect(dto.text).toBe('Thank you for the feedback.');
  });
});
