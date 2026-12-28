import type { FastifyReply, FastifyRequest } from 'fastify';
import { OAuth2Client } from 'google-auth-library';
import { jwtVerify, SignJWT } from 'jose';
import { prisma } from './db.js';
import { env } from './env.js';

const google = new OAuth2Client();
const secret = new TextEncoder().encode(env.JWT_SECRET);
const ISSUER = 'navigauge';
const SESSION_DAYS = 60;

export type GoogleProfile = { sub: string; email: string; name: string; picture: string | null };

/** Checks a Google ID token from the app (signature, expiry, audience) and returns the account. */
export async function verifyGoogleToken(idToken: string): Promise<GoogleProfile> {
  const ticket = await google.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_IDS });
  const p = ticket.getPayload();
  if (!p?.sub || !p.email) throw new Error('Token has no account');
  if (p.email_verified === false) throw new Error('Google email not verified');
  return { sub: p.sub, email: p.email, name: p.name || p.email.split('@')[0], picture: p.picture ?? null };
}

/** Session token for the app, valid SESSION_DAYS. Signing in again with Google gives a new one. */
export function signSession(userId: string) {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DAYS}d`)
    .sign(secret);
}

/** The user id in a session token, or null if it is invalid or expired. */
export async function verifySession(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secret, { issuer: ISSUER, algorithms: ['HS256'] });
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    userId: string;
  }
}

/** Route guard: needs "Authorization: Bearer <session token>" of an existing account. */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const userId = token ? await verifySession(token) : null;
  const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }) : null;
  if (!user) return reply.code(401).send({ error: 'Sign in again' });
  req.userId = user.id;
}
