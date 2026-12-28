import 'dotenv/config';
import { z } from 'zod';

const list = (s: string) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

const Env = z.object({
  DATABASE_URL: z.string().min(1),
  /** Signs the app's session tokens. Long and random: `openssl rand -base64 48`. */
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  /** OAuth client IDs whose Google ID tokens are accepted: the Web client ID the app passes as webClientId. */
  GOOGLE_CLIENT_IDS: z.string().default('').transform(list),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.string().default('development'),
  /** "1" turns on POST /auth/dev (sign in by name, no Google) for local testing. Never in production. */
  DEV_LOGIN: z.string().optional(),
});

const parsed = Env.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment:', z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export const devLogin = env.DEV_LOGIN === '1' && env.NODE_ENV !== 'production';
