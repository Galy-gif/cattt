import type {
  CalendarScopeConfig,
  CalendarWriteRequest,
  CalendarWriteResult,
  ConnectorAccountRecord,
  ConnectorAdapter,
  RawConnectorItemInput,
} from "./types.ts";

function unfoldIcsLines(icsText: string): string[] {
  return icsText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

/** 解析 RFC 5545 DTSTART/DTEND（支持 YYYYMMDDTHHMMSSZ、本地时间与全天 YYYYMMDD）。 */
export function parseIcsTimestamp(rawValue: string, paramPart = ""): number | null {
  const trimmed = rawValue.trim();
  const utcMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(trimmed);
  if (utcMatch) {
    return Date.UTC(
      Number(utcMatch[1]),
      Number(utcMatch[2]) - 1,
      Number(utcMatch[3]),
      Number(utcMatch[4]),
      Number(utcMatch[5]),
      Number(utcMatch[6]),
    );
  }
  const localMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(trimmed);
  if (localMatch) {
    // 默认按东八区（Asia/Shanghai，UTC+8）换算，避免依赖本机时区
    const offsetHours = /TZID=UTC/i.test(paramPart) ? 0 : 8;
    return Date.UTC(
      Number(localMatch[1]),
      Number(localMatch[2]) - 1,
      Number(localMatch[3]),
      Number(localMatch[4]) - offsetHours,
      Number(localMatch[5]),
      Number(localMatch[6]),
    );
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    return Date.UTC(
      Number(dateOnly[1]),
      Number(dateOnly[2]) - 1,
      Number(dateOnly[3]) ,
      0,
      0,
      0,
    ) - 8 * 60 * 60 * 1000;
  }
  return null;
}

/** 解析标准 .ics / CalDAV VEVENT 文本为白名单过滤后的 L1 日历条目。 */
export function parseIcsEvents(
  icsText: string,
  scope: CalendarScopeConfig = {},
  calendarName?: string,
): RawConnectorItemInput[] {
  const allowedCalendars = scope.calendar_names?.map((item) => item.trim()).filter(Boolean) ?? [];
  const lines = unfoldIcsLines(icsText);
  let detectedCalendar = calendarName ?? "";
  let inEvent = false;
  let current: Record<string, { value: string; params: string }> = {};
  const results: RawConnectorItemInput[] = [];

  for (const line of lines) {
    if (!inEvent && /^X-WR-CALNAME[:;]/i.test(line)) {
      const idx = line.indexOf(":");
      if (idx >= 0) {
        detectedCalendar = unescapeIcsText(line.slice(idx + 1));
      }
      continue;
    }
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      current = {};
      continue;
    }
    if (line === "END:VEVENT" && inEvent) {
      inEvent = false;
      const calName = current.CATEGORIES?.value || detectedCalendar;
      if (allowedCalendars.length > 0 && calName && !allowedCalendars.includes(calName)) {
        continue;
      }
      const uid = current.UID?.value.trim();
      const summary = unescapeIcsText(current.SUMMARY?.value ?? "");
      if (!uid || !summary) {
        continue;
      }
      const startAt = current.DTSTART ? parseIcsTimestamp(current.DTSTART.value, current.DTSTART.params) : null;
      const endAt = current.DTEND ? parseIcsTimestamp(current.DTEND.value, current.DTEND.params) : null;
      const cancelled = (current.STATUS?.value ?? "").toUpperCase() === "CANCELLED";
      results.push({
        external_id: uid,
        item_kind: "calendar_event",
        title: summary.slice(0, 400),
        body_text: unescapeIcsText(current.DESCRIPTION?.value ?? "").slice(0, 8000),
        start_at: startAt,
        end_at: endAt,
        metadata: {
          ...(calName ? { calendar_name: calName } : {}),
          ...(current.LOCATION?.value ? { location: unescapeIcsText(current.LOCATION.value).slice(0, 200) } : {}),
        },
        deleted: cancelled,
      });
      continue;
    }
    if (!inEvent) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const semi = left.indexOf(";");
    const key = (semi >= 0 ? left.slice(0, semi) : left).toUpperCase();
    const params = semi >= 0 ? left.slice(semi + 1) : "";
    current[key] = { value, params };
  }
  return results;
}

export interface CalendarAdapterOptions {
  kind?: "apple_calendar" | "google_calendar";
  fetchIcs?: (url: string, signal: AbortSignal) => Promise<string>;
  writeEvent?: (request: CalendarWriteRequest, signal: AbortSignal) => Promise<CalendarWriteResult>;
}

/**
 * 系统日历 / CalDAV / ICS 连接器适配器。
 * - eventkit_bridge 模式：由 macOS/iOS 原生 EventKit 主动通过 /v2/connectors/:id/ingest 推入白名单日程；
 * - ics_url / caldav 模式：由宿主按需拉取并解析 VEVENT（可覆盖已订阅的飞书/Google/Exchange 日历）。
 */
export class CalendarConnectorAdapter implements ConnectorAdapter {
  readonly kind: "apple_calendar" | "google_calendar";
  private readonly fetchIcs: (url: string, signal: AbortSignal) => Promise<string>;
  private readonly writeEvent?: (request: CalendarWriteRequest, signal: AbortSignal) => Promise<CalendarWriteResult>;

  constructor(options: CalendarAdapterOptions = {}) {
    this.kind = options.kind ?? "apple_calendar";
    this.fetchIcs = options.fetchIcs ?? (async (url, signal) => {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        throw new Error(`ics_fetch_failed:${response.status}`);
      }
      return response.text();
    });
    this.writeEvent = options.writeEvent;
  }

  async sync(
    account: ConnectorAccountRecord,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<{ items: RawConnectorItemInput[]; nextCursor: string | null }> {
    const scope = account.scopeConfig as CalendarScopeConfig;
    if (!scope.ics_url) {
      // EventKit 桥接模式由本机 macOS/iOS 主动推入增量，sync 不报错也不破坏现有数据
      return { items: [], nextCursor: cursor };
    }
    const icsText = await this.fetchIcs(scope.ics_url, signal);
    const items = parseIcsEvents(icsText, scope);
    return { items, nextCursor: `ics:${items.length}` };
  }

  async writeCalendarEvent(
    request: CalendarWriteRequest,
    signal: AbortSignal,
  ): Promise<CalendarWriteResult> {
    if (!this.writeEvent) {
      throw new Error("calendar_write_executor_unavailable");
    }
    return this.writeEvent(request, signal);
  }
}
