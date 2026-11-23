// GitHub App JWT (RS256). The private key never leaves the backend process.

import { createSign } from 'node:crypto';
import { EvaError } from '@eva/shared';

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function createAppJwt(appId: string, privateKey: string, now = Date.now()): string {
  if (!appId) throw new EvaError('provider_misconfigured', 'GitHub App id is not configured');
  if (!privateKey.includes('PRIVATE KEY')) {
    throw new EvaError('provider_misconfigured', 'GitHub App private key is not a PEM key');
  }

  const issuedAt = Math.floor(now / 1000) - 60;
  const expiresAt = issuedAt + 600; // GitHub allows at most 10 minutes.
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat: issuedAt, exp: expiresAt, iss: appId }));
  const signingInput = `${header}.${payload}`;

  try {
    const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey);
    return `${signingInput}.${base64url(signature)}`;
  } catch (error) {
    throw new EvaError('provider_misconfigured', 'Unable to sign the GitHub App JWT', {
      cause: error,
    });
  }
}
