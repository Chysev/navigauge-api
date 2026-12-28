import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { prisma } from './db.js';
import { env } from './env.js';
import { handleSocket, rideEnded } from './live.js';
import { endExpiredRides } from './rides.js';
import { routes } from './routes.js';

const app = Fastify({
  logger: { level: env.NODE_ENV === 'production' ? 'info' : 'debug' },
  trustProxy: true, // runs behind a TLS reverse proxy
  bodyLimit: 16 * 1024,
});

// The app authenticates with a bearer token, not cookies, so any origin may call (web preview).
await app.register(cors, { origin: true, methods: ['GET', 'POST', 'PATCH', 'DELETE'] });
await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
await app.register(routes);
app.get('/ws', { websocket: true }, (socket) => handleSocket(socket));

// Rides end by themselves after a day.
const sweep = setInterval(async () => {
  try {
    for (const id of await endExpiredRides()) rideEnded(id);
  } catch (e) {
    app.log.error(e, 'Ending old rides failed');
  }
}, 10 * 60_000);

const shutdown = async () => {
  clearInterval(sweep);
  await app.close();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: env.PORT, host: env.HOST });
