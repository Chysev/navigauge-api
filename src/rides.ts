import { randomInt } from 'node:crypto';
import { prisma } from './db.js';
import { Prisma } from './generated/prisma/client.js';

// Unambiguous characters only (no 0/O, 1/I/L), so a code read out loud or off a screen works.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
export const MAX_MEMBERS = 30;
/** Rides end by themselves this long after they were created. */
const MAX_RIDE_MS = 24 * 3600_000;

const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

export type Destination = { name: string; lat: number; lon: number };
export type MemberDto = { userId: string; name: string; avatarUrl: string | null; joinedAt: string };
export type RideDto = {
  id: string;
  code: string;
  name: string;
  hostId: string;
  destination: Destination | null;
  createdAt: string;
  members: MemberDto[];
};

const rideInclude = {
  members: { where: { leftAt: null }, orderBy: { joinedAt: 'asc' }, include: { user: { select: { name: true, avatarUrl: true } } } },
} satisfies Prisma.RideInclude;
type RideRow = Prisma.RideGetPayload<{ include: typeof rideInclude }>;

export function toDto(r: RideRow): RideDto {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    hostId: r.hostId,
    destination: r.destName != null && r.destLat != null && r.destLon != null ? { name: r.destName, lat: r.destLat, lon: r.destLon } : null,
    createdAt: r.createdAt.toISOString(),
    members: r.members.map((m) => ({ userId: m.userId, name: m.user.name, avatarUrl: m.user.avatarUrl, joinedAt: m.joinedAt.toISOString() })),
  };
}

export const getRide = async (id: string) => {
  const r = await prisma.ride.findUnique({ where: { id }, include: rideInclude });
  return r ? toDto(r) : null;
};

/** End rides that ran past MAX_RIDE_MS. Returns their ids. */
export async function endExpiredRides(): Promise<string[]> {
  const old = await prisma.ride.findMany({ where: { status: 'ACTIVE', createdAt: { lt: new Date(Date.now() - MAX_RIDE_MS) } }, select: { id: true } });
  if (old.length) await prisma.ride.updateMany({ where: { id: { in: old.map((r) => r.id) } }, data: { status: 'ENDED', endedAt: new Date() } });
  return old.map((r) => r.id);
}

/** The active ride this user is in, if any. */
export async function currentRide(userId: string): Promise<RideDto | null> {
  const m = await prisma.rideMember.findFirst({
    where: { userId, leftAt: null, ride: { status: 'ACTIVE', createdAt: { gte: new Date(Date.now() - MAX_RIDE_MS) } } },
    orderBy: { joinedAt: 'desc' },
    select: { rideId: true },
  });
  return m ? getRide(m.rideId) : null;
}

/**
 * Leave every active ride. A ride whose last rider leaves ends; if the host leaves, the rider who
 * joined next becomes host. Returns what changed so the live hub can tell the others.
 */
export async function leaveAll(userId: string, tx: Prisma.TransactionClient = prisma) {
  const changed: { rideId: string; ended: boolean }[] = [];
  const mine = await tx.rideMember.findMany({ where: { userId, leftAt: null, ride: { status: 'ACTIVE' } }, select: { rideId: true } });
  for (const { rideId } of mine) {
    await tx.rideMember.update({ where: { rideId_userId: { rideId, userId } }, data: { leftAt: new Date() } });
    const next = await tx.rideMember.findFirst({ where: { rideId, leftAt: null }, orderBy: { joinedAt: 'asc' }, select: { userId: true } });
    if (!next) {
      await tx.ride.update({ where: { id: rideId }, data: { status: 'ENDED', endedAt: new Date() } });
      changed.push({ rideId, ended: true });
    } else {
      await tx.ride.updateMany({ where: { id: rideId, hostId: userId }, data: { hostId: next.userId } });
      changed.push({ rideId, ended: false });
    }
  }
  return changed;
}

/** Start a ride with this user as host (leaving any other ride first). */
export async function createRide(userId: string, name: string, dest: Destination | null) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const left = await leaveAll(userId, tx);
        const ride = await tx.ride.create({
          data: {
            code: newCode(),
            name,
            hostId: userId,
            destName: dest?.name ?? null,
            destLat: dest?.lat ?? null,
            destLon: dest?.lon ?? null,
            members: { create: { userId } },
          },
          include: rideInclude,
        });
        return { ride: toDto(ride), left };
      });
    } catch (e) {
      // Join code already taken: try another.
      if (attempt < 5 && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') continue;
      throw e;
    }
  }
}

export class RideError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Join the active ride with this code (leaving any other ride first). */
export async function joinRide(userId: string, rawCode: string) {
  const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return prisma.$transaction(async (tx) => {
    const ride = await tx.ride.findUnique({ where: { code }, select: { id: true, status: true, createdAt: true } });
    if (!ride || ride.status !== 'ACTIVE' || ride.createdAt.getTime() < Date.now() - MAX_RIDE_MS) throw new RideError(404, 'No active ride with that code');
    const already = await tx.rideMember.findUnique({ where: { rideId_userId: { rideId: ride.id, userId } } });
    if (already && !already.leftAt) return { ride: toDto((await tx.ride.findUnique({ where: { id: ride.id }, include: rideInclude }))!), left: [] };
    const count = await tx.rideMember.count({ where: { rideId: ride.id, leftAt: null } });
    if (count >= MAX_MEMBERS) throw new RideError(409, `This ride is full (${MAX_MEMBERS} riders)`);
    const left = await leaveAll(userId, tx);
    await tx.rideMember.upsert({
      where: { rideId_userId: { rideId: ride.id, userId } },
      create: { rideId: ride.id, userId },
      update: { leftAt: null, joinedAt: new Date() },
    });
    return { ride: toDto((await tx.ride.findUnique({ where: { id: ride.id }, include: rideInclude }))!), left };
  });
}

/** The host changes the ride's name or destination. */
export async function updateRide(userId: string, rideId: string, change: { name?: string; destination?: Destination | null }) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId }, select: { hostId: true, status: true } });
  if (!ride || ride.status !== 'ACTIVE') throw new RideError(404, 'Ride not found');
  if (ride.hostId !== userId) throw new RideError(403, 'Only the ride leader can change this');
  const data: Prisma.RideUpdateInput = {};
  if (change.name !== undefined) data.name = change.name;
  if (change.destination !== undefined) {
    data.destName = change.destination?.name ?? null;
    data.destLat = change.destination?.lat ?? null;
    data.destLon = change.destination?.lon ?? null;
  }
  return toDto(await prisma.ride.update({ where: { id: rideId }, data, include: rideInclude }));
}

/** The host ends the ride for everyone. */
export async function endRide(userId: string, rideId: string) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId }, select: { hostId: true, status: true } });
  if (!ride || ride.status !== 'ACTIVE') throw new RideError(404, 'Ride not found');
  if (ride.hostId !== userId) throw new RideError(403, 'Only the ride leader can end the ride');
  await prisma.ride.update({ where: { id: rideId }, data: { status: 'ENDED', endedAt: new Date() } });
}

export const recentSignals = (rideId: string) =>
  prisma.rideSignal.findMany({ where: { rideId }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, userId: true, kind: true, createdAt: true } });
