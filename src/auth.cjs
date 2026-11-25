'use strict';

function validateAuthorizeAttempt(attempt) {
  let authorizeUrl;
  try { authorizeUrl = new URL(String(attempt?.authorizeUrl || '')); }
  catch { throw new Error('The guild server returned an invalid Discord login.'); }
  if (authorizeUrl.protocol !== 'https:' || authorizeUrl.hostname !== 'discord.com' || authorizeUrl.pathname !== '/oauth2/authorize' || !/^[A-Za-z0-9_-]{43}$/.test(String(attempt?.pollToken || ''))) {
    throw new Error('The guild server returned an invalid Discord login.');
  }
  return { authorizeUrl, pollToken: attempt.pollToken, expiresIn: Math.min(Number(attempt.expiresIn || 600), 600) };
}

function validateCompanionSession(result) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(result?.sessionToken || '')) || !/^\d{5,25}$/.test(String(result?.profile?.id || '')) || typeof result?.profile?.name !== 'string' || !Array.isArray(result?.profile?.roles)) {
    throw new Error('The guild server returned an invalid companion session.');
  }
  return result;
}

module.exports = { validateAuthorizeAttempt, validateCompanionSession };
