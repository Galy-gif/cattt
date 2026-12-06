import { z } from "zod";
export const lifeProvider = z.enum(["notion", "gmail"]);
export const lifeCategory = z.enum(["course", "travel", "bill", "other"]);
export const lifeCategories = lifeCategory.options;
export const lifeScope = z.strictObject({
  notionPages: z
    .array(z.string().regex(/^[a-f0-9-]{32,36}$/i))
    .max(12)
    .default([]),
  notionDatabases: z
    .array(z.string().regex(/^[a-f0-9-]{32,36}$/i))
    .max(6)
    .default([]),
  gmailQuery: z.string().trim().max(500).default(""),
  categories: z
    .array(lifeCategory)
    .max(4)
    .default(["course", "travel", "bill", "other"]),
});
export type LifeScope = z.infer<typeof lifeScope>;
export const connectLife = z
  .strictObject({
    provider: lifeProvider,
    scope: lifeScope,
    consent: z.literal(true),
  })
  .refine(
    (v) =>
      v.provider === "gmail"
        ? !!v.scope.gmailQuery
        : !!(v.scope.notionPages.length + v.scope.notionDatabases.length),
    "请选择读取范围",
  );
export type LifeConnection = {
  id: string;
  member_id: string;
  provider: "notion" | "gmail";
  scope_json: string;
  status: "connecting" | "active" | "error" | "disconnected";
  credentials_json: string | null;
  generation: number;
  last_synced_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};
export const lifeCandidate = z.strictObject({
  key: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  category: lifeCategory,
  dueAt: z.number().int().positive().nullable(),
  dateOnly: z.boolean().default(false),
  status: z.enum(["open", "done", "cancelled"]).default("open"),
  evidence: z.string().min(1).max(1200),
});
export type LifeCandidate = z.infer<typeof lifeCandidate>;
export const lifeDocument = z.strictObject({
  externalId: z.string().min(1).max(300),
  title: z.string().max(300),
  body: z.string().max(16000),
  url: z.url(),
  version: z.string().min(1).max(200),
  deleted: z.boolean().default(false),
  candidates: z.array(lifeCandidate).max(24),
  extractionVersion: z.number().int().nonnegative().default(0),
});
export type LifeDocument = z.infer<typeof lifeDocument>;
export type LifeItem = {
  id: string;
  connection_id: string;
  document_id: string;
  member_id: string;
  source_key: string;
  title: string;
  category: string;
  due_at: number | null;
  date_only: number;
  evidence: string;
  status: string;
  local_status: string | null;
  revision: number;
  notified_revision: number | null;
  source_state: string;
  override_json: string | null;
  details: string | null;
  review_source_version: string | null;
  subject_id: string;
  acknowledged_revision: number | null;
  acknowledged_at: number | null;
  snooze_until: number | null;
  reminder_generation: number;
  previous_due_at: number | null;
  change_reason: string | null;
  created_at: number;
  updated_at: number;
};
export const lifeAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("done") }),
  z.strictObject({ action: z.literal("acknowledge") }),
  z.strictObject({ action: z.literal("incorrect") }),
  z.strictObject({ action: z.literal("use") }),
  z.strictObject({ action: z.literal("dismiss") }),
  z.strictObject({
    action: z.literal("snooze"),
    until: z.number().int().positive(),
  }),
]);
