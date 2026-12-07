import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { normalizeEmail } from './normalize-email';
import { LoginDto } from '../auth/dto/login.dto';
import { RegisterDto } from '../auth/dto/register.dto';
import { ForgotPasswordBodyDto, ResendOtpDto } from '../auth/dto/otp-flows.dto';

describe('normalizeEmail', () => {
  it('trims and lower-cases strings, leaves other values alone', () => {
    expect(normalizeEmail('  John@X.COM ')).toBe('john@x.com');
    expect(normalizeEmail(undefined)).toBeUndefined();
    expect(normalizeEmail({ $ne: null })).toEqual({ $ne: null }); // still rejected later by @IsEmail
  });

  it('login / register / otp DTOs lower-case the e-mail before use', async () => {
    const login = plainToInstance(LoginDto, { email: 'Owner@Edudeen.COM', password: 'x', role: 'user' });
    expect(login.email).toBe('owner@edudeen.com');
    expect(await validate(login)).toHaveLength(0);

    const reg = plainToInstance(RegisterDto, { name: 'A', role: 'user', email: ' Buyer@Mail.com ', password: 'Passw0rd!test' });
    expect(reg.email).toBe('buyer@mail.com');

    expect(plainToInstance(ResendOtpDto, { email: 'A@B.com', role: 'user' }).email).toBe('a@b.com');
    expect(plainToInstance(ForgotPasswordBodyDto, { email: 'A@B.com', role: 'user' }).email).toBe('a@b.com');
  });

  it('an operator object is still not a valid e-mail', async () => {
    const login = plainToInstance(LoginDto, { email: { $ne: null }, password: 'x', role: 'user' });
    expect((await validate(login)).length).toBeGreaterThan(0);
  });
});
