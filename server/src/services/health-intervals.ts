import { getSetting, setSetting } from '../db/index.js';

// How often the scheduled health pass checks the keys of each provider (#2752).
// One default for all providers, and an optional time of its own per provider,
// both set on the Keys page. HEALTH_CHECK_INTERVAL_MS (#1593) is the default
// until one is saved there.

const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
// Floor of 60s: a misconfigured tiny interval turns the health pass into a
// self-inflicted abuse-shaped flood, which is the exact traffic #553/#1599 are
// about. Anything below the floor falls back to the default.
export const MIN_CHECK_INTERVAL_MS = 60 * 1000;
export const MAX_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** "Only when I click": no scheduled check, except of a new or a failed key. */
export const CHECKS_OFF = 0;

/** Base cadence from HEALTH_CHECK_INTERVAL_MS (#1593): fleets on providers that
 *  dislike frequent key checks want a slower pass; a fresh install being shaken
 *  out wants a faster one. Read once at module load. */
function getCheckIntervalMs(): number {
  const n = Number(process.env.HEALTH_CHECK_INTERVAL_MS);
  return Number.isInteger(n) && n >= MIN_CHECK_INTERVAL_MS ? n : DEFAULT_CHECK_INTERVAL_MS;
}
export const HEALTH_CHECK_INTERVAL_MS = getCheckIntervalMs();

// A key parked at 'error' is out of rotation, so only a check brings it back:
// it is never left alone for longer than this, whatever the provider's time.
export const ERROR_RECHECK_MS = 60 * 60 * 1000;

const SETTING = 'health_check_intervals';

export interface HealthCheckIntervals {
  defaultMs: number;
  /** Only the providers that have a time of their own. */
  platforms: Record<string, number>;
}

export function isCheckInterval(value: unknown): value is number {
  return Number.isInteger(value) && (value === CHECKS_OFF
    || ((value as number) >= MIN_CHECK_INTERVAL_MS && (value as number) <= MAX_CHECK_INTERVAL_MS));
}

function readStored(): { defaultMs?: number; platforms: Record<string, number> } {
  try {
    const raw = JSON.parse(getSetting(SETTING) ?? '{}');
    return {
      ...(isCheckInterval(raw?.defaultMs) ? { defaultMs: raw.defaultMs } : {}),
      platforms: Object.fromEntries(
        Object.entries(raw?.platforms ?? {}).filter((entry): entry is [string, number] => isCheckInterval(entry[1])),
      ),
    };
  } catch {
    return { platforms: {} };
  }
}

export function getHealthCheckIntervals(): HealthCheckIntervals {
  const stored = readStored();
  return { defaultMs: stored.defaultMs ?? HEALTH_CHECK_INTERVAL_MS, platforms: stored.platforms };
}

/** Save the given times and keep the others; null goes back to the default. */
export function updateHealthCheckIntervals(patch: { defaultMs?: number | null; platforms?: Record<string, number | null> }): void {
  const stored = readStored();
  if (patch.defaultMs === null) delete stored.defaultMs;
  else if (patch.defaultMs !== undefined) stored.defaultMs = patch.defaultMs;
  for (const [platform, ms] of Object.entries(patch.platforms ?? {})) {
    if (ms === null) delete stored.platforms[platform];
    else stored.platforms[platform] = ms;
  }
  setSetting(SETTING, JSON.stringify(stored));
}

export function healthCheckIntervalFor(platform: string, intervals = getHealthCheckIntervals()): number {
  return Object.hasOwn(intervals.platforms, platform) ? intervals.platforms[platform] : intervals.defaultMs;
}

/** How often the pass itself runs: the shortest time in use, and at least as
 *  often as a failed key needs it. Each pass then takes only the keys that are
 *  due. With no time of its own anywhere, all of this is off: one pass over every
 *  key at the base cadence. */
export function healthPassIntervalMs(intervals = getHealthCheckIntervals()): number {
  if (intervals.defaultMs === HEALTH_CHECK_INTERVAL_MS && Object.keys(intervals.platforms).length === 0) return HEALTH_CHECK_INTERVAL_MS;
  const times = [intervals.defaultMs, ...Object.values(intervals.platforms)].filter(ms => ms !== CHECKS_OFF);
  return Math.min(ERROR_RECHECK_MS, ...times);
}
