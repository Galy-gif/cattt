import { z } from "zod";
import type { SqlDriver } from "../storage/driver";
import { settings, nextLocalTime } from "../household/attention";
export const notificationPreferences = z.strictObject({
  pushEnabled: z.boolean().default(true),
  startMinute: z.number().int().min(0).max(1439).default(540),
  endMinute: z.number().int().min(0).max(1439).default(1320),
  dailyLimit: z.number().int().min(0).max(100).default(12),
  minIntervalMinutes: z.number().int().min(0).max(1440).default(15),
  companionDailyLimit: z.number().int().min(0).max(100).default(2),
  companionIntervalMinutes: z.number().int().min(0).max(1440).default(240),
});
export type NotificationPreferences = z.infer<typeof notificationPreferences>;
export function getNotificationPreferences(
  db: SqlDriver,
  member: string,
): NotificationPreferences {
  const row = db.queryOne<{ value_json: string }>(
    "SELECT value_json FROM notification_preferences WHERE member_id=?",
    [member],
  );
  return notificationPreferences.parse(row ? JSON.parse(row.value_json) : {});
}
export function saveNotificationPreferences(
  db: SqlDriver,
  member: string,
  raw: unknown,
) {
  const value = notificationPreferences.parse(raw);
  db.exec(
    "INSERT INTO notification_preferences VALUES(?,?) ON CONFLICT(member_id) DO UPDATE SET value_json=excluded.value_json",
    [member, JSON.stringify(value)],
  );
  // Reconsider waiting deliveries immediately under the new policy, without duplicating sent ones.
  db.exec(
    "UPDATE notification_deliveries SET next_at=0 WHERE member_id=? AND status='pending'",
    [member],
  );
  return value;
}
export function preferredWindow(db: SqlDriver, member: string, now: number) {
  const p = getNotificationPreferences(db, member);
  const tz = settings(db, member)?.tz ?? "Asia/Shanghai";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const minute =
    Number(parts.find((x) => x.type === "hour")!.value) * 60 +
    Number(parts.find((x) => x.type === "minute")!.value);
  const inside =
    p.startMinute === p.endMinute ||
    (p.startMinute < p.endMinute
      ? minute >= p.startMinute && minute < p.endMinute
      : minute >= p.startMinute || minute < p.endMinute);
  return inside
    ? now
    : nextLocalTime(
        now,
        tz,
        Math.floor(p.startMinute / 60),
        p.startMinute % 60,
      );
}
