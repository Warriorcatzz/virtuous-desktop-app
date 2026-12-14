'use strict';
(function (root) {
  const EXPIRED_MESSAGE = 'Discord connection expired. Reconnect Discord to synchronise.';
  function sessionExpired(expiresAt, now = Date.now()) {
    // Older configurations did not save an expiry. Their server-side session
    // validation remains authoritative until a new connection supplies one.
    if (expiresAt == null || expiresAt === '') return false;
    const expires = Date.parse(expiresAt);
    return !Number.isFinite(expires) || expires <= now;
  }
  function connectionStatus(config, now = Date.now()) {
    if (config.authRequired || sessionExpired(config.expiresAt, now)) return {
      status: 'auth-required', loginLabel: 'Reconnect Discord', description: EXPIRED_MESSAGE,
    };
    if (config.profile) return { status: 'connected', loginLabel: 'Connect Discord', description: 'Verified Virtuous Discord member' };
    return { status: 'disconnected', loginLabel: 'Connect Discord', description: 'Only Virtuous members can synchronise.' };
  }
  function requireActiveSession(config, now = Date.now()) {
    if (sessionExpired(config.expiresAt, now)) throw Object.assign(new Error(EXPIRED_MESSAGE), { code: 'AUTH_REQUIRED' });
  }
  const api = { EXPIRED_MESSAGE, sessionExpired, connectionStatus, requireActiveSession };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VirtuousSessionStatus = api;
})(globalThis);
