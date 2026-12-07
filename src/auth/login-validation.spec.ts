import { ValidationPipe } from '@nestjs/common';
import { GLOBAL_VALIDATION_OPTIONS } from '../common/validation.config';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ForgotPasswordBodyDto } from './dto/otp-flows.dto';

/** The REAL app-wide pipe (same options as main.ts): a normal sign-in body must come out intact. */
describe('global ValidationPipe with the account DTOs', () => {
  const pipe = new ValidationPipe(GLOBAL_VALIDATION_OPTIONS);
  const run = (metatype: any, body: any) => pipe.transform(body, { type: 'body', metatype });

  it('LoginDto keeps email (lower-cased), password, role and totp', async () => {
    const out: any = await run(LoginDto, { email: 'Owner@Edudeen.com', password: 'Passw0rd!x', role: 'user', totp: '123456' });
    expect(out.email).toBe('owner@edudeen.com');
    expect(out.password).toBe('Passw0rd!x');
    expect(out.role).toBe('user');
    expect(out.totp).toBe('123456');
  });

  it('RegisterDto and ForgotPasswordBodyDto pass a normal body too', async () => {
    await expect(run(RegisterDto, { name: 'A', role: 'user', email: 'a@b.com', password: 'Passw0rd!x', phone: '0300', address: 'x' })).resolves.toBeTruthy();
    const f: any = await run(ForgotPasswordBodyDto, { email: 'A@B.com', role: 'user' });
    expect(f.email).toBe('a@b.com');
  });

  it('a missing body is still rejected', async () => {
    await expect(run(LoginDto, {})).rejects.toBeTruthy();
  });
});
