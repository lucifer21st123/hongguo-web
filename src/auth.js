import crypto from 'node:crypto';

export const SESSION_COOKIE = 'hg_session';
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      try {
        out[k] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        out[k] = part.slice(i + 1).trim();
      }
    }
  }
  return out;
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(pw, stored) {
  const i = String(stored || '').indexOf(':');
  if (i <= 0) return false;
  const salt = stored.slice(0, i);
  const want = stored.slice(i + 1);
  const got = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(want, 'hex'));
}

export function sessionUser(store, req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const s = store.session(token);
  if (!s) return null;
  if (s.expires - Date.now() < 7 * 24 * 3600 * 1000) {
    store.data.sessions[token].expires = Date.now() + SESSION_TTL_MS;
    store.flush();
  }
  return s.user;
}

export function setSessionCookie(res, token, maxAgeSec) {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`
  );
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
