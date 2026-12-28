// Shapes shared with the app (src/group/protocol.ts there mirrors these). Validated on the way in.
import { z } from 'zod';

/** Quick messages a rider can send to the group. */
export const SIGNALS = ['stop_now', 'stop_soon', 'slow_down', 'speed_up', 'need_fuel', 'regroup', 'hazard', 'ok'] as const;
export type SignalKind = (typeof SIGNALS)[number];

const num = (min: number, max: number) => z.number().finite().min(min).max(max);

/** One rider's live readings, sent every few seconds while in a group ride. */
export const Telemetry = z.object({
  lat: num(-90, 90),
  lon: num(-180, 180),
  accuracyM: num(0, 10_000).nullable(),
  speedKmh: num(0, 400),
  headingDeg: num(0, 360).nullable(),
  fuelL: num(0, 100),
  tankL: num(1, 100),
  rangeKm: num(0, 10_000),
  kmPerLNow: num(0, 300).nullable(),
  avgKmPerL: num(0, 300),
  styleRatio: num(0, 10).nullable(),
  tripKm: num(0, 1_000_000),
  bike: z.string().max(80),
  passenger: z.boolean(),
  topBox: z.boolean(),
  lowFuel: z.boolean(),
  route: z
    .object({
      destName: z.string().max(120),
      leftKm: num(0, 50_000),
      etaS: num(0, 10_000_000),
      leftL: num(0, 1000),
    })
    .nullable(),
});
export type Telemetry = z.infer<typeof Telemetry>;

export const ClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth'), token: z.string().max(2000) }),
  z.object({ type: z.literal('telemetry'), t: Telemetry }),
  z.object({ type: z.literal('signal'), kind: z.enum(SIGNALS) }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const Destination = z.object({ name: z.string().trim().min(1).max(120), lat: num(-90, 90), lon: num(-180, 180) });
