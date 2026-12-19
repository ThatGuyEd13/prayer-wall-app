// Runs on a daily schedule (see migration 0041). Copies every prayer request
// and praise older than one week into the "Archive" tab of the church's
// connected Google Sheet, and only then deletes it from the app. Comments and
// prayer-log rows go with it (they cascade). Nothing is deleted unless Google
// confirmed it wrote the rows first. Add ?dry_run=1 to just count.
import { createClient } from "jsr:@supabase/supabase-js@2";

const SHEET_TITLE = "Prayer Wall — Prayer Log";
const ARCHIVE_TAB = "Archive";
const HEADER = ["Name", "Posted", "Tag", "Audience", "Kind", "Prayed by", "Request", "Comments", "Post ID"];
const ID_COLUMN = "I";
const KEEP_DAYS = 7;
const BATCH = 100;
const MAX_BATCHES = 10;
const TIME_ZONE = "America/Chicago";

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function refreshAccessToken(refreshToken: string) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: Deno.env.get("GOOGLE_CLIENT_ID")!,
      client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET")!,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const resJson = await res.json();
  if (!res.ok) throw new Error("Failed to refresh Google access token: " + JSON.stringify(resJson));
  return resJson.access_token as string;
}

async function sheets(accessToken: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google Sheets error ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

Deno.serve(async (req) => {
  try {
    const expected = Deno.env.get("CRON_SECRET");
    if (!expected) return json({ error: "CRON_SECRET is not set on this function" }, 500);
    if (req.method !== "POST" || req.headers.get("x-cron-secret") !== expected) {
      return json({ error: "Not allowed" }, 403);
    }

    const dryRun = new URL(req.url).searchParams.get("dry_run") === "1";
    const asAdmin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();

    const { data: integration } = await asAdmin
      .from("google_sheets_integration")
      .select("refresh_token, spreadsheet_id")
      .eq("id", true)
      .maybeSingle();

    if (dryRun) {
      const { count } = await asAdmin
        .from("requests")
        .select("id", { count: "exact", head: true })
        .lt("created_at", cutoff);
      return json({ dry_run: true, would_archive: count ?? 0, google_connected: !!integration }, 200);
    }

    if (!integration) {
      return json({ error: "not_connected", message: "Google Sheets isn't connected, so nothing was deleted." }, 409);
    }

    const accessToken = await refreshAccessToken(integration.refresh_token);

    let spreadsheetId = integration.spreadsheet_id as string | null;
    if (!spreadsheetId) {
      const created = await sheets(accessToken, "", {
        method: "POST",
        body: JSON.stringify({ properties: { title: SHEET_TITLE } }),
      });
      spreadsheetId = created.spreadsheetId as string;
      await asAdmin.from("google_sheets_integration").update({ spreadsheet_id: spreadsheetId }).eq("id", true);
    }

    const meta = await sheets(accessToken, `/${spreadsheetId}?fields=sheets.properties.title`);
    const hasArchive = (meta.sheets || []).some((s: any) => s.properties?.title === ARCHIVE_TAB);
    if (!hasArchive) {
      await sheets(accessToken, `/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({ requests: [{ addSheet: { properties: { title: ARCHIVE_TAB } } }] }),
      });
      await sheets(accessToken, `/${spreadsheetId}/values/${ARCHIVE_TAB}!A1?valueInputOption=RAW`, {
        method: "PUT",
        body: JSON.stringify({ values: [HEADER] }),
      });
    }

    let archived = 0;
    let deleted = 0;

    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const { data: posts, error: postsErr } = await asAdmin
        .from("requests")
        .select("id, owner_id, text, tag, audience, kind, created_at")
        .lt("created_at", cutoff)
        .order("created_at", { ascending: true })
        .limit(BATCH);
      if (postsErr) throw new Error(postsErr.message);
      if (!posts || posts.length === 0) break;

      const ids = posts.map((p) => p.id as string);
      const [{ data: prayers }, { data: comments }] = await Promise.all([
        asAdmin.from("prayer_log").select("request_id, prayed_by").in("request_id", ids),
        asAdmin.from("comments").select("request_id, author_id, text, created_at").in("request_id", ids).order("created_at", { ascending: true }),
      ]);

      const personIds = new Set<string>(posts.map((p) => p.owner_id as string));
      (prayers || []).forEach((p) => personIds.add(p.prayed_by as string));
      (comments || []).forEach((c) => personIds.add(c.author_id as string));
      const { data: people } = await asAdmin.from("profiles").select("id, name").in("id", [...personIds]);
      const nameOf = new Map((people || []).map((p) => [p.id as string, p.name as string]));

      // Skip rows already in the sheet (a previous run may have archived them
      // but failed before deleting), so a retry never duplicates anything.
      const existing = await sheets(accessToken, `/${spreadsheetId}/values/${ARCHIVE_TAB}!${ID_COLUMN}:${ID_COLUMN}`);
      const alreadyArchived = new Set<string>((existing.values || []).flat() as string[]);

      const rows = posts
        .filter((p) => !alreadyArchived.has(p.id as string))
        .map((p) => [
          nameOf.get(p.owner_id as string) || "",
          new Date(p.created_at as string).toLocaleString("en-US", { timeZone: TIME_ZONE }),
          p.tag,
          p.audience === "church" ? "Whole church" : "Pastors only",
          p.kind,
          (prayers || [])
            .filter((x) => x.request_id === p.id)
            .map((x) => nameOf.get(x.prayed_by as string) || "")
            .join(", "),
          p.text,
          (comments || [])
            .filter((c) => c.request_id === p.id)
            .map((c) => `${nameOf.get(c.author_id as string) || ""}: ${c.text}`)
            .join("\n"),
          p.id,
        ]);

      if (rows.length > 0) {
        const result = await sheets(
          accessToken,
          `/${spreadsheetId}/values/${ARCHIVE_TAB}!A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
          { method: "POST", body: JSON.stringify({ values: rows }) },
        );
        const written = result.updates?.updatedRows;
        if (typeof written === "number" && written < rows.length) {
          throw new Error(`Google only confirmed ${written} of ${rows.length} rows — nothing was deleted this round.`);
        }
        archived += rows.length;
      }

      const { error: delErr } = await asAdmin.from("requests").delete().in("id", ids);
      if (delErr) throw new Error("Archived but could not delete: " + delErr.message);
      deleted += ids.length;

      if (posts.length < BATCH) break;
    }

    return json({ ok: true, archived, deleted }, 200);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
