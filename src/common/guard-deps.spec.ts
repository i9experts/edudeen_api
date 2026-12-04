import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

/**
 * JwtAuthGuard / OptionalJwtAuthGuard inject RedisService. A module whose controllers use them must import
 * RedisModule (it is not global): otherwise Nest builds the guard with an undefined RedisService and every request
 * fails at runtime with "Cannot read properties of undefined (reading 'isConnected')" — unit tests that mock the
 * guard never notice. This scans every feature module folder.
 */
const SRC = join(__dirname, '..');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

describe('modules using JwtAuthGuard import RedisModule', () => {
  const modules = files(SRC).filter(
    (f) => f.endsWith('.module.ts') && !f.endsWith('app.module.ts'),
  );
  for (const mod of modules) {
    const dir = mod.slice(0, mod.lastIndexOf('/'));
    const controllers = readdirSync(dir).filter(
      (n) => /controllers?\.ts$/.test(n) && !n.endsWith('.spec.ts'),
    );
    const usesGuard = controllers.some((c) =>
      /@UseGuards\([^)]*JwtAuthGuard/.test(readFileSync(join(dir, c), 'utf8')),
    );
    if (!usesGuard) continue;
    it(mod.slice(SRC.length + 1), () => {
      expect(readFileSync(mod, 'utf8')).toMatch(/\bRedisModule\b/);
    });
  }
});
