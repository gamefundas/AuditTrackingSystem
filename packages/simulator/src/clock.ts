import { AsyncLocalStorage } from "node:async_hooks";

/** Simulated clock: sim time advances `speed` seconds per wall second from a fixed start. */
export class SimClock {
  private anchorWall = Date.now();
  private anchorSim: number;
  private paused = false;
  private _speed: number;
  constructor(public readonly start: Date, speed: number) {
    this.anchorSim = start.getTime();
    this._speed = speed;
  }
  get speed(): number { return this._speed; }
  now(): Date {
    return new Date(this.paused ? this.anchorSim : this.anchorSim + (Date.now() - this.anchorWall) * this._speed);
  }
  /** Change speed without moving the clock. */
  setSpeed(speed: number): void {
    const t = this.now().getTime();
    this.anchorSim = t; this.anchorWall = Date.now(); this._speed = speed;
  }
  pause(): void { if (!this.paused) { this.anchorSim = this.now().getTime(); this.paused = true; } }
  resume(): void { if (this.paused) { this.anchorWall = Date.now(); this.paused = false; } }
  get isPaused(): boolean { return this.paused; }
}

export const iso = (d: Date) => d.toISOString();
export const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (d: string | Date, n: number): string => {
  const t = typeof d === "string" ? new Date(d + "T00:00:00Z") : new Date(d);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

/** Runs jobs on sim-time schedules. Jobs never overlap with themselves. */
export class Scheduler {
  private jobs: { name: string; nextAt: number; run: () => Promise<void>; every?: number; dailyAt?: number; running: boolean; lastRunMs?: number }[] = [];
  private timer?: NodeJS.Timeout;
  constructor(private clock: SimClock, private onError: (name: string, e: unknown) => void) {}

  /** Every `simMinutes` of sim time, first run after one period. */
  every(name: string, simMinutes: number, run: () => Promise<void>): void {
    const every = simMinutes * 60_000;
    this.jobs.push({ name, every, nextAt: this.clock.now().getTime() + every, run, running: false });
  }
  /** Once per sim day at the given UTC time (e.g. "10:00"); next occurrence from now. */
  dailyAt(name: string, hhmm: string, run: () => Promise<void>): void {
    const [h, m] = hhmm.split(":").map(Number) as [number, number];
    const dayMs = 86_400_000;
    const now = this.clock.now().getTime();
    const todayAt = Math.floor(now / dayMs) * dayMs + (h * 60 + m) * 60_000;
    this.jobs.push({ name, dailyAt: dayMs, nextAt: todayAt >= now ? todayAt : todayAt + dayMs, run, running: false });
  }
  /** One-off at an absolute sim time. */
  at(name: string, when: Date, run: () => Promise<void>): void {
    this.jobs.push({ name, nextAt: when.getTime(), run, running: false });
  }
  start(): void {
    this.timer = setInterval(() => this.tick(), 200);
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }
  private tick(): void {
    if (this.clock.isPaused) return;
    const now = this.clock.now().getTime();
    for (const j of this.jobs) {
      if (j.nextAt > now || j.running) continue;
      const wasDue = j.nextAt;
      j.running = true;
      j.run().catch((e) => this.onError(j.name, e)).finally(() => {
        j.running = false;
        j.lastRunMs = Date.now();
      });
      if (j.every) j.nextAt = Math.max(wasDue + j.every, now - j.every); // skip missed periods when overloaded
      else if (j.dailyAt) j.nextAt = wasDue + j.dailyAt;
      else j.nextAt = Infinity;
    }
    this.jobs = this.jobs.filter((j) => j.nextAt !== Infinity);
  }
}

/**
 * The logical time of a unit of work. A job that is slowed by back-pressure still stamps everything it records with the
 * simulated time it started, the way a real service stamps changes with the time the transaction committed.
 */
export const opTime = new AsyncLocalStorage<Date>();
export const withOpTime = <T>(at: Date, fn: () => Promise<T>): Promise<T> => opTime.run(at, fn);
