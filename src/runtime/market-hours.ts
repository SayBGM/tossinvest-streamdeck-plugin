import type { Market, MarketCalendar } from "../types.js";
import { marketDate } from "../toss/rest-client.js";

export type MarketPhase = "open" | "closed" | "holiday";

const RETRY_MS = 5 * 60_000;

interface Entry {
  calendar?: MarketCalendar;
  loadedOn?: string;
  retryAt: number;
  inFlight?: Promise<void>;
}

/**
 * Trading hours from the official calendar, read once per Seoul date. Every
 * answer is undefined until a calendar is known, so callers keep their
 * ordinary behaviour when the lookup fails.
 */
export class MarketHours {
  private readonly entries = new Map<Market, Entry>();

  constructor(
    private readonly fetchCalendar: (market: Market) => Promise<MarketCalendar>,
    private readonly onChange: () => void,
  ) {}

  /** Never rejects; a failed lookup is retried after five minutes. */
  load(market: Market): Promise<void> {
    const entry = this.entries.get(market) ?? { retryAt: 0 };
    this.entries.set(market, entry);
    if (entry.inFlight) return entry.inFlight;
    const today = marketDate(new Date().toISOString(), "KR");
    if (entry.loadedOn === today || Date.now() < entry.retryAt) return Promise.resolve();
    entry.inFlight = this.fetchCalendar(market).then(
      (calendar) => {
        entry.calendar = calendar;
        entry.loadedOn = today;
        entry.inFlight = undefined;
        this.onChange();
      },
      () => {
        entry.retryAt = Date.now() + RETRY_MS;
        entry.inFlight = undefined;
      },
    );
    return entry.inFlight;
  }

  phase(market: Market, now = Date.now()): MarketPhase | undefined {
    const calendar = this.entries.get(market)?.calendar;
    if (!calendar) return undefined;
    const days = [calendar.previous, calendar.today, calendar.next];
    if (days.some((day) => day.opensAt !== undefined && day.opensAt <= now && now < day.closesAt!)) {
      return "open";
    }
    // An old calendar says nothing about the days after its last one.
    if (this.nextOpen(market, now) === undefined) return undefined;
    return calendar.today.opensAt === undefined ? "holiday" : "closed";
  }

  nextOpen(market: Market, now = Date.now()): number | undefined {
    const calendar = this.entries.get(market)?.calendar;
    return [calendar?.today.opensAt, calendar?.next.opensAt]
      .find((opensAt) => opensAt !== undefined && opensAt > now);
  }

  /** Trading date of the latest session that had opened by `time`. */
  tradingDateAt(market: Market, time: number): string | undefined {
    const calendar = this.entries.get(market)?.calendar;
    if (!calendar) return undefined;
    return [calendar.next, calendar.today, calendar.previous]
      .find((day) => day.opensAt !== undefined && day.opensAt <= time)?.date;
  }
}
