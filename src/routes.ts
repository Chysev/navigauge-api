import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser, signSession, verifyGoogleToken } from './auth.js';
import { prisma } from './db.js';
import { devLogin, env } from './env.js';
import { dropUser, rideChanged, rideEnded } from './live.js';
import { Destination } from './protocol.js';
import { createRide, currentRide, endRide, getRide, joinRide, leaveAll, RideError, updateRide } from './rides.js';

type User = { id: string; email: string; name: string; avatarUrl: string | null };
const publicUser = (u: User) => ({ id: u.id, email: u.email, name: u.name, avatarUrl: u.avatarUrl });

const RideName = z.string().trim().min(1).max(60);

/** Tell riders of rides someone left (or that ended because of it). */
async function announceLeft(left: { rideId: string; ended: boolean }[]) {
  for (const l of left) {
    if (l.ended) rideEnded(l.rideId);
    else {
      const ride = await getRide(l.rideId);
      if (ride) rideChanged(ride);
    }
  }
}

// Join codes are short: limit wrong guesses per user.
const joinTries = new Map<string, number[]>();
const JOIN_WINDOW_MS = 10 * 60_000;
const JOIN_MAX = 10;
function tooManyJoins(userId: string) {
  const now = Date.now();
  const recent = (joinTries.get(userId) ?? []).filter((t) => now - t < JOIN_WINDOW_MS);
  recent.push(now);
  joinTries.set(userId, recent);
  return recent.length > JOIN_MAX;
}

export async function routes(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof RideError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'Invalid request', details: z.flattenError(err).fieldErrors });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    req.log.error(err);
    return reply.code(500).send({ error: 'Server error' });
  });

  app.get('/health', async () => ({ ok: true }));

  /** Public settings the app reads at sign-in, so a new Google client needs no app rebuild. */
  app.get('/config', async () => ({ googleWebClientId: env.GOOGLE_CLIENT_IDS[0] ?? null }));

  // ---- Accounts ------------------------------------------------------------------------------

  /** Sign in (or sign up) with a Google ID token from the app. */
  app.post('/auth/google', async (req, reply) => {
    if (env.GOOGLE_CLIENT_IDS.length === 0) return reply.code(503).send({ error: 'Google sign-in is not set up on the server' });
    const { idToken } = z.object({ idToken: z.string().min(10).max(5000) }).parse(req.body);
    let profile;
    try {
      profile = await verifyGoogleToken(idToken);
    } catch (e) {
      req.log.warn({ err: e }, 'Google token rejected');
      return reply.code(401).send({ error: 'Google sign-in failed' });
    }
    const user = await prisma.user.upsert({
      where: { googleSub: profile.sub },
      create: { googleSub: profile.sub, email: profile.email, name: profile.name, avatarUrl: profile.picture },
      update: { email: profile.email, name: profile.name, avatarUrl: profile.picture, lastSeenAt: new Date() },
    });
    return { token: await signSession(user.id), user: publicUser(user) };
  });

  if (devLogin) {
    app.log.warn('DEV_LOGIN is on: anyone can sign in by name. Local testing only.');
    app.post('/auth/dev', async (req) => {
      const { name } = z.object({ name: z.string().trim().min(1).max(40) }).parse(req.body);
      const sub = `dev:${name.toLowerCase()}`;
      const user = await prisma.user.upsert({
        where: { googleSub: sub },
        create: { googleSub: sub, email: `${name.toLowerCase()}@dev.local`, name },
        update: {},
      });
      return { token: await signSession(user.id), user: publicUser(user) };
    });
  }

  app.get('/me', { preHandler: requireUser }, async (req) => {
    const user = await prisma.user.update({ where: { id: req.userId }, data: { lastSeenAt: new Date() } });
    return { user: publicUser(user) };
  });

  /** Delete the account and everything stored for it. */
  app.delete('/me', { preHandler: requireUser }, async (req) => {
    const left = await leaveAll(req.userId);
    await announceLeft(left);
    // Rides this user still leads (already ended ones) go with the account.
    await prisma.user.delete({ where: { id: req.userId } });
    dropUser(req.userId);
    return { ok: true };
  });

  // ---- Group rides ---------------------------------------------------------------------------

  app.get('/rides/current', { preHandler: requireUser }, async (req) => ({ ride: await currentRide(req.userId) }));

  app.post('/rides', { preHandler: requireUser }, async (req) => {
    const body = z.object({ name: RideName, destination: Destination.nullable().optional() }).parse(req.body);
    const { ride, left } = await createRide(req.userId, body.name, body.destination ?? null);
    await announceLeft(left);
    return { ride };
  });

  app.post('/rides/join', { preHandler: requireUser }, async (req, reply) => {
    if (tooManyJoins(req.userId)) return reply.code(429).send({ error: 'Too many tries. Wait a few minutes.' });
    const { code } = z.object({ code: z.string().min(4).max(12) }).parse(req.body);
    const { ride, left } = await joinRide(req.userId, code);
    await announceLeft(left);
    rideChanged(ride);
    return { ride };
  });

  app.patch('/rides/:id', { preHandler: requireUser }, async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const body = z.object({ name: RideName.optional(), destination: Destination.nullable().optional() }).parse(req.body);
    const ride = await updateRide(req.userId, id, body);
    rideChanged(ride);
    return { ride };
  });

  app.post('/rides/:id/leave', { preHandler: requireUser }, async (req) => {
    z.object({ id: z.string().max(40) }).parse(req.params);
    await announceLeft(await leaveAll(req.userId));
    return { ok: true };
  });

  app.post('/rides/:id/end', { preHandler: requireUser }, async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    await endRide(req.userId, id);
    rideEnded(id);
    return { ok: true };
  });
}
