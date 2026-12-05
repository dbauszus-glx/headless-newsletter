import { createHash, randomBytes } from 'node:crypto';

const tokenPattern = /^hnl_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function generateToken() {
  const token = `hnl_${randomBytes(32).toString('base64url')}`;
  return { token, digest: hashToken(token) };
}

export function bearerDigest(authorization: string | undefined) {
  const token = authorization?.match(/^Bearer +([^ ]+)$/i)?.[1];
  return token && tokenPattern.test(token) ? hashToken(token) : undefined;
}
