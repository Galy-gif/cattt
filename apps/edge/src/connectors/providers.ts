import { z } from "zod";
import {
  explicitLifeDate,
  candidateKey,
  type LifeCandidate,
  type LifeScope,
} from "@cattt/core";
import type { Env } from "../env";
import { ConnectorFailure, connectorJSON } from "./http";
export type SourceDocument = {
  externalId: string;
  title: string;
  body: string;
  url: string;
  version: string;
  deleted: boolean;
  structured?: LifeCandidate[];
};
const rich = z.array(
  z.object({
    plain_text: z.string().optional(),
    text: z.object({ content: z.string() }).optional(),
  }),
);
function richText(raw: unknown): string {
  return rich
    .parse(raw)
    .map((t) => t.plain_text ?? t.text?.content ?? "")
    .join("");
}
const pageSchema = z.object({
  id: z.string(),
  url: z.string(),
  last_edited_time: z.string(),
  archived: z.boolean().optional(),
  in_trash: z.boolean().optional(),
  properties: z.record(z.string(), z.unknown()),
});
function notionDocument(
  raw: unknown,
  blocks: string,
  tz: string,
): SourceDocument {
  const p = pageSchema.parse(raw);
  let title = "未命名事项",
    date: { label: string; value: string } | undefined,
    done = false;
  const lines: string[] = [],
    dates: { label: string; value: string }[] = [];
  for (const [label, rawProp] of Object.entries(p.properties)) {
    const v = z.object({ type: z.string() }).passthrough().parse(rawProp);
    let value = "";
    if (v.type === "title") {
      title = richText(v.title);
      value = title;
    }
    if (v.type === "rich_text") value = richText(v.rich_text);
    if (v.type === "date" && v.date) {
      const d = z.object({ start: z.string() }).parse(v.date);
      value = d.start;
      dates.push({ label, value });
    }
    if (v.type === "status" && v.status) {
      value = z.object({ name: z.string() }).parse(v.status).name;
      done = /^(done|complete|completed|已完成|完成|已提交)$/i.test(value);
    }
    if (
      v.type === "checkbox" &&
      /完成|提交|done|complete/i.test(label) &&
      v.checkbox === true
    )
      done = true;
    if (value) lines.push(`${label}: ${value}`);
  }
  const deadlines = dates.filter((d) =>
    /截止|到期|提交|due|deadline/i.test(d.label),
  );
  date =
    deadlines.length === 1
      ? deadlines[0]
      : dates.length === 1 && /上课|考试|活动|开始|行程|start|event|appointment/i.test(dates[0]!.label)
        ? dates[0]
        : undefined;
  const category =
    /作业|课程|课表|考试|assignment|tutorial|lecture|quiz|exam/i.test(title)
      ? "course"
      : /行程|航班|车票|flight|travel/i.test(title)
        ? "travel"
        : /账单|还款|bill|invoice/i.test(title)
          ? "bill"
          : "other";
  const parsed = date ? explicitLifeDate(date.value, tz) : null;
  const body = [...lines, blocks].join("\n").slice(0, 16000);
  return {
    externalId: p.id,
    title,
    body,
    url: p.url,
    version: p.last_edited_time,
    deleted: !!(p.archived || p.in_trash),
    ...(parsed && date
      ? {
          structured: [
            {
              key: candidateKey(title, category),
              title: title.slice(0, 200),
              category,
              dueAt: parsed.at,
              dateOnly: parsed.dateOnly,
              evidence: `${date.label}: ${date.value}`,
              status: done ? "done" : "open",
            },
          ],
        }
      : {}),
  };
}
export async function notionSources(
  env: Env,
  token: string,
  scope: LifeScope,
  tz: string,
) {
  const headers = {
    authorization: "Bearer " + token,
    "Notion-Version": "2025-09-03",
    "content-type": "application/json",
  };
  const get = (path: string, body?: unknown) =>
    connectorJSON(env, "https://api.notion.com/v1/" + path, {
      headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const pageList = z.object({
    results: z.array(z.unknown()),
    has_more: z.boolean(),
    next_cursor: z.string().nullable(),
  });
  let requests = 0;
  async function blocks(id: string, depth = 0): Promise<string> {
    let cursor: string | null = null,
      parts: string[] = [];
    do {
      if (++requests > 60) throw new ConnectorFailure("scope_too_large");
      const response = pageList.parse(
        await get(
          `blocks/${encodeURIComponent(id)}/children?page_size=100${cursor ? "&start_cursor=" + encodeURIComponent(cursor) : ""}`,
        ),
      );
      for (const raw of response.results) {
        const b = z
          .object({
            id: z.string(),
            type: z.string(),
            has_children: z.boolean().optional(),
          })
          .passthrough()
          .parse(raw);
        const content = z
          .object({
            rich_text: z.unknown().optional(),
            checked: z.boolean().optional(),
            cells: z.array(z.unknown()).optional(),
          })
          .passthrough()
          .safeParse(b[b.type]);
        if (content.success) {
          if (content.data.rich_text)
            parts.push(
              (content.data.checked ? "[已完成] " : "") +
                richText(content.data.rich_text),
            );
          if (content.data.cells)
            parts.push(content.data.cells.map(richText).join(" | "));
        }
        // Child pages/databases need explicit selection; do not walk the workspace through them.
        if (
          b.has_children &&
          !["child_page", "child_database", "synced_block"].includes(b.type)
        ) {
          if (depth >= 3) throw new ConnectorFailure("scope_too_large");
          parts.push(await blocks(b.id, depth + 1));
        }
      }
      cursor = response.has_more ? response.next_cursor : null;
      if (response.has_more && !cursor)
        throw new ConnectorFailure("invalid_source");
      if (parts.join("\n").length > 14000)
        throw new ConnectorFailure("scope_too_large");
    } while (cursor);
    return parts.join("\n");
  }
  const pages = new Map<string, unknown>();
  for (const id of scope.notionPages) {
    const raw = await get("pages/" + encodeURIComponent(id));
    pages.set(pageSchema.parse(raw).id, raw);
  }
  for (const id of scope.notionDatabases) {
    const database = z
      .object({ data_sources: z.array(z.object({ id: z.string() })) })
      .parse(await get("databases/" + encodeURIComponent(id)));
    for (const source of database.data_sources) {
      let cursor: string | null = null;
      do {
        if (++requests > 60) throw new ConnectorFailure("scope_too_large");
        const res = pageList.parse(
          await get(`data_sources/${source.id}/query`, {
            page_size: 100,
            ...(cursor ? { start_cursor: cursor } : {}),
          }),
        );
        for (const p of res.results) pages.set(pageSchema.parse(p).id, p);
        if (pages.size > 100) throw new ConnectorFailure("scope_too_large");
        cursor = res.has_more ? res.next_cursor : null;
        if (res.has_more && !cursor)
          throw new ConnectorFailure("invalid_source");
      } while (cursor);
    }
  }
  const docs: SourceDocument[] = [];
  for (const [id, raw] of pages) {
    const page = pageSchema.parse(raw);
    docs.push(
      notionDocument(
        raw,
        page.archived || page.in_trash ? "" : await blocks(id),
        tz,
      ),
    );
  }
  return docs;
}
const headerSchema = z.array(z.object({ name: z.string(), value: z.string() }));
function decodeBody(value: string) {
  const base = value.replaceAll("-", "+").replaceAll("_", "/");
  return new TextDecoder().decode(
    Uint8Array.from(atob(base + "=".repeat((4 - (base.length % 4)) % 4)), (x) =>
      x.charCodeAt(0),
    ),
  );
}
function mailBody(raw: unknown, depth = 0): string {
  if (depth > 12) throw new ConnectorFailure("invalid_source");
  const p = z
    .object({
      mimeType: z.string(),
      body: z.object({ data: z.string().optional() }).optional(),
      parts: z.array(z.unknown()).optional(),
    })
    .parse(raw);
  if (p.mimeType === "text/plain" && p.body?.data)
    return decodeBody(p.body.data);
  if (p.parts) {
    const plain = p.parts.map((x) => mailBody(x, depth + 1)).filter(Boolean);
    if (plain.length) return plain.join("\n");
  }
  if (p.mimeType === "text/html" && p.body?.data)
    return decodeBody(p.body.data)
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&");
  return "";
}
export async function gmailSources(env: Env, token: string, scope: LifeScope) {
  const headers = { authorization: "Bearer " + token };
  const get = (path: string) =>
    connectorJSON(
      env,
      "https://gmail.googleapis.com/gmail/v1/users/me/" + path,
      { headers },
    );
  const result = z
    .object({
      messages: z.array(z.object({ id: z.string() })).optional(),
      nextPageToken: z.string().optional(),
    })
    .parse(
      await get(
        "messages?maxResults=50&q=" +
          encodeURIComponent(`(${scope.gmailQuery}) -in:trash -in:spam`),
      ),
    );
  if (result.nextPageToken) throw new ConnectorFailure("scope_too_large");
  const docs: SourceDocument[] = [];
  for (const message of result.messages ?? []) {
    const raw = z
      .object({
        id: z.string(),
        historyId: z.string(),
        internalDate: z.string(),
        payload: z.object({ headers: headerSchema }).passthrough(),
        labelIds: z.array(z.string()).optional(),
      })
      .parse(
        await get(
          "messages/" + encodeURIComponent(message.id) + "?format=full",
        ),
      );
    const title =
      raw.payload.headers.find((h) => h.name.toLowerCase() === "subject")
        ?.value ?? "无主题邮件";
    const sender =
      raw.payload.headers.find((h) => h.name.toLowerCase() === "from")?.value ??
      "";
    const text = `主题: ${title}\n发件人: ${sender}\n${mailBody(raw.payload)}`;
    if (text.length > 16000) throw new ConnectorFailure("scope_too_large");
    docs.push({
      externalId: raw.id,
      title: title.slice(0, 300),
      body: text,
      url: "https://mail.google.com/mail/u/0/#all/" + raw.id,
      version: raw.historyId,
      deleted:
        raw.labelIds?.some((x) => ["TRASH", "SPAM"].includes(x)) ?? false,
    });
  }
  return docs;
}
