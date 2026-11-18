import type { Rng } from "./rng.js";

const DAY = 86_400_000;

/** Shift an instant into the learner's local working window (Mon-Fri, 08:00-18:00 local, uniformly placed). */
export function nextWorkingTime(t: number, utcOffsetMin: number, rng: Rng): number {
  const off = utcOffsetMin * 60_000;
  let local = t + off;
  const hourOf = (x: number) => (x - Math.floor(x / DAY) * DAY) / 3_600_000;
  const dowOf = (x: number) => (Math.floor(x / DAY) + 4) % 7; // 0=Sun
  const place = (x: number) => Math.floor(x / DAY) * DAY + (8 + rng.next() * 10) * 3_600_000;
  let h = hourOf(local);
  if (h >= 18) { local = place(local + DAY); }
  else if (h < 8) { local = place(local); }
  let dow = dowOf(local);
  if (dow === 6) local = place(local + 2 * DAY);
  else if (dow === 0) local = place(local + DAY);
  return local - off;
}

/** Time until a learner's next activity. People start earlier on long deadlines only rarely: most act close to the due date. */
export function activityDelayMs(rng: Rng, nowMs: number, dueMs: number): number {
  const daysToDue = (dueMs - nowMs) / DAY;
  const meanDays = daysToDue < 0 ? 4 : Math.max(0.5, Math.min(40, daysToDue * 0.5 + 0.5));
  return Math.max(10 * 60_000, rng.exp(meanDays * DAY));
}
