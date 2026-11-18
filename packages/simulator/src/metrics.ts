import { EventEmitter } from "node:events";

const BUCKET_MIN = 10;
export const BUCKETS = (24 * 60) / BUCKET_MIN;

export interface FeedItem { t: string; kind: string; text: string; meta?: Record<string, unknown> }

/** In-memory counters, per-day time series (10 sim-minute buckets) and small feeds for the dashboard. */
export class Metrics extends EventEmitter {
  counters: Record<string, number> = {};
  series: Record<string, number[]> = {};
  dayIndex = 0;
  feeds: Record<string, FeedItem[]> = {};
  gauges: Record<string, unknown> = {};

  inc(name: string, simNow: Date, n = 1): void {
    this.counters[name] = (this.counters[name] ?? 0) + n;
    const b = Math.floor((simNow.getUTCHours() * 60 + simNow.getUTCMinutes()) / BUCKET_MIN);
    const s = (this.series[name] ??= new Array(BUCKETS).fill(0));
    s[b]! += n;
  }
  newDay(index: number): void {
    this.dayIndex = index;
    this.series = {};
  }
  feed(name: string, item: FeedItem, max = 60): void {
    const f = (this.feeds[name] ??= []);
    f.unshift(item);
    if (f.length > max) f.length = max;
  }
  gauge(name: string, value: unknown): void { this.gauges[name] = value; }
}
