// Live part of group rides over WebSocket. Readings and positions are kept in memory only, for
// riders of the same ride, and dropped when the ride ends or the server restarts.
import type { WebSocket } from 'ws';
import { verifySession } from './auth.js';
import { prisma } from './db.js';
import { ClientMessage, type SignalKind, type Telemetry } from './protocol.js';
import { currentRide, recentSignals, type RideDto } from './rides.js';

const AUTH_TIMEOUT_MS = 10_000;
const PING_MS = 25_000;
// Faster than this per rider is dropped (the app sends about every 3 s).
const MIN_TELEMETRY_MS = 1_000;
const MIN_SIGNAL_MS = 2_000;
// Live readings older than this are forgotten.
const LIVE_TTL_MS = 15 * 60_000;

type Live = { t: Telemetry; at: number };
type Conn = { socket: WebSocket; userId: string; rideId: string; lastTelemetry: number; lastSignal: number; alive: boolean };
type Room = { conns: Set<Conn>; live: Map<string, Live> };

export type ServerMessage =
  | { type: 'snapshot'; now: number; ride: RideDto; live: Record<string, Live>; online: string[]; signals: SignalDto[] }
  | { type: 'telemetry'; now: number; userId: string; t: Telemetry; at: number }
  | { type: 'presence'; userId: string; online: boolean }
  | { type: 'signal'; now: number; signal: SignalDto }
  | { type: 'ride'; ride: RideDto }
  | { type: 'ended' }
  | { type: 'error'; message: string };
type SignalDto = { id: string; userId: string; kind: SignalKind | string; at: number };

const rooms = new Map<string, Room>();

const room = (rideId: string) => {
  let r = rooms.get(rideId);
  if (!r) {
    r = { conns: new Set(), live: new Map() };
    rooms.set(rideId, r);
  }
  return r;
};

const send = (socket: WebSocket, msg: ServerMessage) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
};

function broadcast(rideId: string, msg: ServerMessage, except?: Conn) {
  const r = rooms.get(rideId);
  if (!r) return;
  const data = JSON.stringify(msg);
  for (const c of r.conns) if (c !== except && c.socket.readyState === c.socket.OPEN) c.socket.send(data);
}

const online = (r: Room) => [...new Set([...r.conns].map((c) => c.userId))];

/** Handles one app connection: authenticate, join the rider's current ride, relay readings and signals. */
export function handleSocket(socket: WebSocket) {
  let conn: Conn | null = null;
  let authing = false;
  const authTimer = setTimeout(() => socket.close(4001, 'auth timeout'), AUTH_TIMEOUT_MS);

  // A database error must not take the server down: log it and drop that message.
  socket.on('message', (raw) => {
    onMessage(raw).catch((e) => {
      console.error('Group ride message failed', e);
      if (!conn) socket.close(1011, 'server error');
    });
  });

  const onMessage = async (raw: unknown) => {
    let msg: ClientMessage;
    try {
      const parsed = ClientMessage.safeParse(JSON.parse(String(raw)));
      if (!parsed.success) return send(socket, { type: 'error', message: 'Bad message' });
      msg = parsed.data;
    } catch {
      return send(socket, { type: 'error', message: 'Bad message' });
    }

    if (!conn) {
      if (authing) return; // still checking the first message
      if (msg.type !== 'auth') return socket.close(4001, 'auth first');
      authing = true;
      clearTimeout(authTimer);
      const userId = await verifySession(msg.token);
      if (!userId) return socket.close(4001, 'sign in again');
      const ride = await currentRide(userId);
      if (!ride) return socket.close(4004, 'not in a ride');
      if (socket.readyState !== socket.OPEN) return;
      conn = { socket, userId, rideId: ride.id, lastTelemetry: 0, lastSignal: 0, alive: true };
      const r = room(ride.id);
      const wasOnline = online(r).includes(userId);
      r.conns.add(conn);
      const now = Date.now();
      for (const [id, l] of r.live) if (now - l.at > LIVE_TTL_MS) r.live.delete(id);
      const signals = (await recentSignals(ride.id)).map((s) => ({ id: s.id, userId: s.userId, kind: s.kind, at: s.createdAt.getTime() }));
      send(socket, { type: 'snapshot', now, ride, live: Object.fromEntries(r.live), online: online(r), signals });
      if (!wasOnline) broadcast(ride.id, { type: 'presence', userId, online: true }, conn);
      return;
    }

    const now = Date.now();
    if (msg.type === 'telemetry') {
      if (now - conn.lastTelemetry < MIN_TELEMETRY_MS) return;
      conn.lastTelemetry = now;
      const live = { t: msg.t, at: now };
      room(conn.rideId).live.set(conn.userId, live);
      broadcast(conn.rideId, { type: 'telemetry', now, userId: conn.userId, ...live }, conn);
    } else if (msg.type === 'signal') {
      if (now - conn.lastSignal < MIN_SIGNAL_MS) return;
      conn.lastSignal = now;
      const s = await prisma.rideSignal.create({ data: { rideId: conn.rideId, userId: conn.userId, kind: msg.kind } });
      broadcast(conn.rideId, { type: 'signal', now, signal: { id: s.id, userId: s.userId, kind: s.kind, at: s.createdAt.getTime() } });
    }
  };

  socket.on('pong', () => {
    if (conn) conn.alive = true;
  });

  socket.on('close', () => {
    clearTimeout(authTimer);
    if (!conn) return;
    const r = rooms.get(conn.rideId);
    if (!r) return;
    r.conns.delete(conn);
    if (!online(r).includes(conn.userId)) broadcast(conn.rideId, { type: 'presence', userId: conn.userId, online: false });
    if (r.conns.size === 0 && r.live.size === 0) rooms.delete(conn.rideId);
  });
}

// Drop connections that stopped answering (phone lost signal without closing the socket).
setInterval(() => {
  for (const r of rooms.values())
    for (const c of r.conns) {
      if (!c.alive) {
        c.socket.terminate();
        continue;
      }
      c.alive = false;
      c.socket.ping();
    }
}, PING_MS).unref();

/** The ride's members or details changed (someone joined or left, new destination). */
export function rideChanged(ride: RideDto) {
  const r = rooms.get(ride.id);
  if (!r) return;
  const members = new Set(ride.members.map((m) => m.userId));
  // Riders who left: forget their readings and close their sockets for this ride.
  for (const id of r.live.keys()) if (!members.has(id)) r.live.delete(id);
  for (const c of r.conns) if (!members.has(c.userId)) c.socket.close(4004, 'left the ride');
  broadcast(ride.id, { type: 'ride', ride });
}

/** The ride ended: tell everyone and close their sockets. */
export function rideEnded(rideId: string) {
  const r = rooms.get(rideId);
  if (!r) return;
  broadcast(rideId, { type: 'ended' });
  for (const c of r.conns) c.socket.close(4000, 'ride ended');
  rooms.delete(rideId);
}

/** Close every socket of a user (account deleted). */
export function dropUser(userId: string) {
  for (const r of rooms.values()) for (const c of r.conns) if (c.userId === userId) c.socket.close(4001, 'signed out');
}
