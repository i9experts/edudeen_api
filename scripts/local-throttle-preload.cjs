// LOCAL ONLY. Disables @nestjs/throttler so seeds/captures are never rate limited.
// Loaded by start-local.mjs via NODE_OPTIONS when LOCAL_DISABLE_THROTTLE=1. Never touches API source.
const Module = require('module');
const orig = Module._load;
Module._load = function (request, ...rest) {
  const m = orig.call(this, request, ...rest);
  if (request === '@nestjs/throttler' && m.ThrottlerGuard && !m.ThrottlerGuard.__off) {
    m.ThrottlerGuard.prototype.canActivate = async () => true;
    m.ThrottlerGuard.__off = true;
    console.log('[local-throttle] throttling DISABLED (local only)');
  }
  return m;
};
