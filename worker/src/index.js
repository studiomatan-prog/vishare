// VISHARE Worker: serves the static pages in /public and the JSON API under /api.
// No npm dependencies: Supabase is reached through its REST API, and R2 upload
// links are presigned here with AWS SigV4 (Web Crypto).

import { presignR2 } from "./sigv4.js";

const MAX_BYTES = 2 * 1024 ** 3; // 2 GB per video
const RAW_KEEP_DAYS = 30;       // raw guest videos are deleted this long after uploads close (only once backed up)
const MOMENTS = ["צילומי חוץ", "חופה", "ריקודים", "סלואו", "ברכות"];

export default {
  // Daily cron (wrangler.toml [triggers]): delete raw guest videos of events that were backed up
  // and whose keep period ended. Events, links and edited videos are never deleted.
  // Hourly cron: if an event waits for its edit (uploads closed / "new version" pressed), start the editing job.
  async scheduled(event, env, ctx) {
    if (event.cron === "0 3 * * *") ctx.waitUntil(purgeRaw(env));
    else ctx.waitUntil(autoeditPending(env).then((l) => (l.length ? startAutoedit(env) : false)).catch(() => {}));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return await api(req, env, url);
      // Guest link: /e/<slug>  -> guest page (slug is read client-side)
      if (/^\/e\/[a-z0-9-]+\/?$/.test(url.pathname)) {
        // Fetch "/guest", not "/guest.html": static assets answer "*.html" with a redirect,
        // which would change the address in the guest's browser and lose the event slug.
        const page = await env.ASSETS.fetch(new Request(new URL("/guest", url), { headers: req.headers }));
        return new Response(page.body, { status: page.status, headers: page.headers });
      }
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "שגיאה בשרת. נסו שוב בעוד רגע." }, 500);
    }
  },
};

/* ---------------- API ---------------- */

async function api(req, env, url) {
  const p = url.pathname.replace(/\/+$/, "");
  const m = req.method;
  let r;

  // Public event info for the guest page
  if (m === "GET" && (r = p.match(/^\/api\/events\/([a-z0-9-]+)$/))) {
    const ev = await eventBySlug(env, r[1]);
    await markVisitor(env, ev.slug, "visits", url.searchParams.get("v"));
    return json(publicEvent(ev));
  }
  // Funnel: the guest started filling the name/phone form (anonymous browser id, no personal data)
  if (m === "POST" && (r = p.match(/^\/api\/events\/([a-z0-9-]+)\/visit$/))) {
    const ev = await eventBySlug(env, r[1]);
    const b = await readJson(req).catch(() => ({}));
    if (b.step === "typing") await markVisitor(env, ev.slug, "typing", b.v);
    return json({ ok: true });
  }

  // Guest joins: name + phone -> private token stored on the guest's phone
  if (m === "POST" && (r = p.match(/^\/api\/events\/([a-z0-9-]+)\/join$/))) {
    const ev = await eventBySlug(env, r[1]);
    const body = await readJson(req);
    const name = String(body.name || "").trim().slice(0, 80);
    const phone = normPhone(body.phone);
    if (!name) throw new HttpError(400, "חסר שם");
    if (!phone) throw new HttpError(400, "מספר הטלפון לא תקין");
    const token = randomToken();
    const [g] = await db(env, "POST", "guests", {
      body: { event_id: ev.id, name, phone, token_hash: await sha256(token) },
    });
    return json({ token, guest: { id: g.id, name: g.name } });
  }

  // ---- Couple (private link: /couple#<token>) ----
  if (p.startsWith("/api/couple")) {
    const ev = await eventFromCoupleAuth(req, env);

    if (m === "GET" && p === "/api/couple") {
      const rows = await db(env, "GET",
        `videos?event_id=eq.${ev.id}&status=eq.uploaded&select=id,kind,moment,created_at,size_bytes,r2_key,guest_id,guests(name)&order=created_at.asc`);
      const videos = await Promise.all(rows.map(async (v, i) => {
        const ext = v.r2_key.split(".").pop();
        return {
          id: v.id, kind: v.kind, moment: v.moment, createdAt: v.created_at, guest: v.guests?.name || "אורח",
          url: await presignR2(env, "GET", v.r2_key, 6 * 3600),
          downloadUrl: await presignR2(env, "GET", v.r2_key, 6 * 3600,
            { "response-content-disposition": `attachment; filename="${ev.slug}-${String(i + 1).padStart(3, "0")}.${ext}"` }),
        };
      }));
      const edits = await db(env, "GET", `edits?event_id=eq.${ev.id}&status=in.(approved,sent)&select=id,moment,r2_key,status&order=created_at.asc`);
      const editsOut = await Promise.all(edits.filter((e) => e.r2_key).map(async (e) => ({
        id: e.id, moment: e.moment,
        url: await presignR2(env, "GET", e.r2_key, 6 * 3600),
        downloadUrl: await presignR2(env, "GET", e.r2_key, 6 * 3600, { "response-content-disposition": `attachment; filename="${ev.slug}-${e.id.slice(0, 6)}.mp4"` }),
      })));
      const inv = await db(env, "GET", `invitees?event_id=eq.${ev.id}&select=id`);
      return json({
        event: { ...publicEvent(ev), package: ev.package, invitedCount: ev.invited_count },
        guestLink: `${url.origin}/e/${ev.slug}`,
        stats: { videos: videos.length, guests: new Set(rows.map((r) => r.guest_id)).size, sizeBytes: rows.reduce((a, r) => a + (r.size_bytes || 0), 0) },
        videos, edits: editsOut, inviteeCount: inv.length,
      });
    }

    // Guest list from Excel/CSV (replaces the previous list)
    if (m === "PUT" && p === "/api/couple/invitees") {
      const b = await readJson(req);
      const seen = new Set();
      const list = (Array.isArray(b.invitees) ? b.invitees : []).slice(0, 3000).map((x) => ({
        event_id: ev.id, name: String(x.name || "").trim().slice(0, 80) || null, phone: normPhone(x.phone),
      })).filter((x) => x.phone && !seen.has(x.phone) && seen.add(x.phone));
      // The package's message quota (events.invited_count). 0 = no limit.
      const quota = Number(ev.invited_count || 0);
      if (quota && list.length > quota)
        throw new HttpError(400, `החבילה שלכם כוללת הודעות לעד ${quota} מוזמנים, ובקובץ יש ${list.length}. הסירו מוזמנים מהקובץ, או פנו ל־LOCO כדי להגדיל את החבילה.`);
      await db(env, "DELETE", `invitees?event_id=eq.${ev.id}`);
      if (list.length) await db(env, "POST", "invitees", { body: list });
      return json({ saved: list.length, quota });
    }
    if (m === "GET" && p === "/api/couple/invitees") {
      const rows = await db(env, "GET", `invitees?event_id=eq.${ev.id}&select=id,name,phone,status,sent_at&order=created_at.asc`);
      return json({ invitees: rows });
    }
    // Couple sent the invite by hand from their own WhatsApp: remember it
    if (m === "POST" && (r = p.match(/^\/api\/couple\/invitees\/([0-9a-f-]{36})\/sent$/))) {
      await db(env, "PATCH", `invitees?id=eq.${r[1]}&event_id=eq.${ev.id}`, { body: { status: "sent", sent_at: new Date().toISOString() } });
      return json({ ok: true });
    }
  }

  // Everything below needs a guest token
  if (p.startsWith("/api/me")) {
    const guest = await guestFromAuth(req, env);
    const ev = await eventById(env, guest.event_id);

    if (m === "GET" && p === "/api/me") {
      return json({ guest: { id: guest.id, name: guest.name }, event: publicEvent(ev) });
    }

    // Ask for an upload link
    if (m === "POST" && p === "/api/me/uploads") {
      if (!isOpen(ev)) throw new HttpError(403, "ההעלאה לאירוע הזה נסגרה");
      const b = await readJson(req);
      const type = String(b.contentType || "");
      const size = Number(b.size || 0);
      if (!type.startsWith("video/")) throw new HttpError(400, "אפשר להעלות רק סרטונים");
      if (!size || size > MAX_BYTES) throw new HttpError(400, "הסרטון גדול מ־2GB");
      const kind = b.kind === "greeting" ? "greeting" : "clip";
      const moment = kind === "greeting" ? "ברכות" : (MOMENTS.includes(b.moment) ? b.moment : null);
      const ext = extFor(type, b.fileName);
      const key = `events/${ev.slug}/${guest.id}/${Date.now()}-${randomToken(6)}.${ext}`;
      const [v] = await db(env, "POST", "videos", {
        body: {
          event_id: ev.id, guest_id: guest.id, kind, moment, r2_key: key,
          file_name: String(b.fileName || "").slice(0, 200), content_type: type, size_bytes: size,
        },
      });
      const uploadUrl = await presignR2(env, "PUT", key, 3600);
      return json({ videoId: v.id, uploadUrl });
    }

    // Confirm an upload finished
    if (m === "POST" && (r = p.match(/^\/api\/me\/uploads\/([0-9a-f-]{36})\/complete$/))) {
      const v = await ownVideo(env, guest, r[1]);
      const head = await env.VIDEOS.head(v.r2_key);
      if (!head) throw new HttpError(409, "הסרטון לא הגיע. נסו להעלות שוב");
      await db(env, "PATCH", `videos?id=eq.${v.id}`, {
        body: { status: "uploaded", uploaded_at: new Date().toISOString(), size_bytes: head.size },
      });
      return json({ ok: true });
    }

    // My videos
    if (m === "GET" && p === "/api/me/videos") {
      const rows = await db(env, "GET",
        `videos?guest_id=eq.${guest.id}&status=eq.uploaded&select=id,kind,moment,created_at,r2_key&order=created_at.desc`);
      const out = await Promise.all(rows.map(async (v) => ({
        id: v.id, kind: v.kind, moment: v.moment, createdAt: v.created_at,
        url: await presignR2(env, "GET", v.r2_key, 3600),
      })));
      return json({ videos: out });
    }

    // Delete one of my videos (removes the file too)
    if (m === "DELETE" && (r = p.match(/^\/api\/me\/videos\/([0-9a-f-]{36})$/))) {
      const v = await ownVideo(env, guest, r[1]);
      await env.VIDEOS.delete(v.r2_key);
      await db(env, "PATCH", `videos?id=eq.${v.id}`, {
        body: { status: "deleted", deleted_at: new Date().toISOString() },
      });
      return json({ ok: true });
    }
  }

  // ---- Admin (LOCO) ----
  if (p.startsWith("/api/admin/")) {
    requireAdmin(req, env);

    if (m === "GET" && p === "/api/admin/events") {
      const evs = await db(env, "GET", "events?select=*&order=event_date.desc");
      const counts = await db(env, "GET", "videos?status=eq.uploaded&select=event_id,guest_id");
      return json({
        events: evs.map(({ couple_token_hash, ...e }) => {
          const vs = counts.filter((c) => c.event_id === e.id);
          return { ...e, videos: vs.length, guests: new Set(vs.map((c) => c.guest_id)).size };
        }),
      });
    }

    if (m === "POST" && p === "/api/admin/events") {
      const b = await readJson(req);
      const slug = String(b.slug || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
      if (!slug || !b.couple_names || !b.event_date) throw new HttpError(400, "חסרים slug, שמות או תאריך");
      const closes = b.upload_closes_at || closeTimeFor(b.event_date);
      const coupleToken = randomToken();
      const [ev] = await db(env, "POST", "events", {
        body: {
          slug, couple_names: b.couple_names, event_type: b.event_type || "חתונה",
          event_date: b.event_date, venue: b.venue || null, package: b.package || "פרימיום",
          invited_count: Number(b.invited_count || 0), upload_closes_at: closes,
          couple_token_hash: await sha256(coupleToken),
        },
      });
      return json({
        event: ev,
        guestLink: `${url.origin}/e/${slug}`,
        coupleLink: `${url.origin}/couple#${coupleToken}`,
      });
    }

    // All uploaded videos of an event, with download links (for editing)
    if (m === "GET" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/videos$/))) {
      const ev = await eventBySlug(env, r[1]);
      const rows = await db(env, "GET",
        `videos?event_id=eq.${ev.id}&status=eq.uploaded&select=id,kind,moment,created_at,size_bytes,r2_key,guests(name,phone)&order=created_at.asc`);
      const out = await Promise.all(rows.map(async (v, i) => {
        const ext = v.r2_key.split(".").pop();
        const name = `${ev.slug}-${String(i + 1).padStart(3, "0")}-${v.kind === "greeting" ? "greeting" : "clip"}.${ext}`;
        return {
          id: v.id, kind: v.kind, moment: v.moment, createdAt: v.created_at, size: v.size_bytes, guest: v.guests,
          url: await presignR2(env, "GET", v.r2_key, 6 * 3600),
          downloadUrl: await presignR2(env, "GET", v.r2_key, 6 * 3600,
            { "response-content-disposition": `attachment; filename="${name}"` }),
          fileName: name,
        };
      }));
      return json({ event: { ...publicEvent(ev), package: ev.package, invitedCount: ev.invited_count, status: ev.status }, videos: out });
    }

    // Update event details (closing time, names, venue, status...)
    if (m === "PATCH" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)$/))) {
      const ev = await eventBySlug(env, r[1]);
      const b = await readJson(req);
      const allowed = ["couple_names", "event_type", "event_date", "venue", "package", "invited_count", "upload_closes_at", "status"];
      const patch = Object.fromEntries(Object.entries(b).filter(([k]) => allowed.includes(k)));
      if (!Object.keys(patch).length) throw new HttpError(400, "אין מה לעדכן");
      const [up] = await db(env, "PATCH", `events?id=eq.${ev.id}`, { body: patch });
      const { couple_token_hash, ...rest } = up;
      return json({ event: rest });
    }

    // Mark raw videos as backed up (allows automatic deletion after the keep period), or undo
    if (m === "POST" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/backed-up$/))) {
      const ev = await eventBySlug(env, r[1]);
      const b = await readJson(req).catch(() => ({}));
      const val = b && b.undo ? null : new Date().toISOString();
      await db(env, "PATCH", `events?id=eq.${ev.id}`, { body: { raw_backed_up_at: val } });
      return json({ rawBackedUpAt: val, rawDeleteAt: rawDeleteAt(ev) });
    }

    // New private link for the couple (the old one stops working)
    if (m === "POST" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/couple-link$/))) {
      const ev = await eventBySlug(env, r[1]);
      const coupleToken = randomToken();
      await db(env, "PATCH", `events?id=eq.${ev.id}`, { body: { couple_token_hash: await sha256(coupleToken) } });
      return json({ coupleLink: `${url.origin}/couple#${coupleToken}` });
    }

    // Link funnel: opened the link -> started the form -> registered -> filmed
    if (m === "GET" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/stats$/))) {
      const ev = await eventBySlug(env, r[1]);
      const [visitors, typing, guests, vids] = await Promise.all([
        countPrefix(env, `stats/${ev.slug}/visits/`), countPrefix(env, `stats/${ev.slug}/typing/`),
        db(env, "GET", `guests?event_id=eq.${ev.id}&select=id`),
        db(env, "GET", `videos?event_id=eq.${ev.id}&status=in.(uploaded,purged)&select=guest_id`),
      ]);
      return json({ visitors, typing, joined: guests.length, filmed: new Set(vids.map((v) => v.guest_id)).size });
    }

    // ---- Edited videos (auto-edit pipeline -> LOCO approval -> couple page) ----
    // The pipeline asks for an upload link; the edit stays 'draft' until the file is in R2.
    if (m === "POST" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/edits$/))) {
      const ev = await eventBySlug(env, r[1]);
      const b = await readJson(req);
      const moment = String(b.moment || "").trim().slice(0, 40) || "סיכום האירוע";
      const [ed] = await db(env, "POST", "edits", { body: { event_id: ev.id, moment, status: "draft" } });
      const key = `edits/${ev.slug}/${ed.id}.mp4`;
      await db(env, "PATCH", `edits?id=eq.${ed.id}`, { body: { r2_key: key } });
      // Report next to the video: music used (for the Envato license), clips, length
      const report = { music: Array.isArray(b.music) ? b.music.slice(0, 20) : [], clips: Array.isArray(b.clips) ? b.clips.slice(0, 300) : [],
        durationSec: Number(b.durationSec || 0) || null, createdAt: new Date().toISOString(),
        options: b.options && typeof b.options === "object" ? JSON.parse(JSON.stringify(b.options).slice(0, 20000)) : {} };
      await env.VIDEOS.put(key + ".json", JSON.stringify(report), { httpMetadata: { contentType: "application/json" } });
      return json({ id: ed.id, uploadUrl: await presignR2(env, "PUT", key, 6 * 3600) });
    }
    if (m === "POST" && (r = p.match(/^\/api\/admin\/edits\/([0-9a-f-]{36})\/ready$/))) {
      const ed = await editById(env, r[1]);
      if (!(await env.VIDEOS.head(ed.r2_key))) throw new HttpError(409, "הקובץ עוד לא עלה");
      await db(env, "PATCH", `edits?id=eq.${ed.id}`, { body: { status: "waiting" } });
      const [ev] = await db(env, "GET", `events?id=eq.${ed.event_id}&select=slug`);
      if (ev) await env.VIDEOS.delete(`autoedit-requests/${ev.slug}.json`); // a "new version" request is done
      return json({ ok: true });
    }

    // Admin button "גרסה חדשה": starts the editing job now (or the hourly check picks it up)
    if (m === "POST" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/edit-request$/))) {
      const ev = await eventBySlug(env, r[1]);
      const b = await readJson(req).catch(() => ({}));
      const ids = (a) => (Array.isArray(a) ? a.filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 300) : []);
      const reqBody = { mood: String(b.mood || "").slice(0, 40), length: Math.min(180, Math.max(15, Number(b.length) || 60)),
        seed: b.seed !== undefined && b.seed !== null ? String(b.seed).slice(0, 40) : String(Date.now()),
        musicPath: b.musicPath ? (musicPath(String(b.musicPath)) || "") : "",
        exclude: ids(b.exclude), endSound: ids(b.endSound), requestedAt: new Date().toISOString(),
        transitions: ["cinematic", "dynamic", "soft", "none"].includes(b.transitions) ? b.transitions : "cinematic",
        skipMoments: Array.isArray(b.skipMoments) ? b.skipMoments.filter((x) => ["צילומי חוץ", "חופה", "ריקודים", "סלואו"].includes(x)) : [],
        moment: ["סיכום האירוע", "צילומי חוץ", "חופה", "ריקודים", "סלואו", "ברכות"].includes(b.moment) ? b.moment : "סיכום האירוע" };
      await env.VIDEOS.put(`autoedit-requests/${ev.slug}.json`, JSON.stringify(reqBody), { httpMetadata: { contentType: "application/json" } });
      let started = false;
      try { started = await startAutoedit(env); } catch {}
      return json({ ok: true, started });
    }
    if (m === "GET" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/edit-request$/))) {
      const ev = await eventBySlug(env, r[1]);
      const o = await env.VIDEOS.get(`autoedit-requests/${ev.slug}.json`);
      return json({ request: o ? JSON.parse(await o.text()) : null });
    }

    // What the scheduled pipeline should edit now:
    //  - events whose uploads closed in the last 7 days, with videos, and no finished edit yet (automatic, after the event)
    //  - events with a "new version" request from the admin page
    // An event whose last 3 tries failed (drafts that never got their file) is skipped until someone asks again.
    if (m === "GET" && p === "/api/admin/autoedit/pending") return json({ events: await autoeditPending(env) });
    if (m === "GET" && (r = p.match(/^\/api\/admin\/events\/([a-z0-9-]+)\/edits$/))) {
      const ev = await eventBySlug(env, r[1]);
      const rows = await db(env, "GET", `edits?event_id=eq.${ev.id}&status=neq.draft&select=*&order=created_at.desc`);
      const out = await Promise.all(rows.filter((e) => e.r2_key).map(async (e) => {
        let report = {};
        try { const o = await env.VIDEOS.get(e.r2_key + ".json"); if (o) report = JSON.parse(await o.text()); } catch {}
        return {
          id: e.id, moment: e.moment, status: e.status, createdAt: e.created_at, approvedAt: e.approved_at,
          music: report.music || [], clips: (report.clips || []).length, durationSec: report.durationSec || null,
          usedClips: [...new Set((report.clips || []).map((c) => c.id))], endSound: (report.clips || []).filter((c) => c.sound).map((c) => c.id),
          options: report.options || {},
          url: await presignR2(env, "GET", e.r2_key, 6 * 3600),
          downloadUrl: await presignR2(env, "GET", e.r2_key, 6 * 3600,
            { "response-content-disposition": `attachment; filename="${ev.slug}-${e.id.slice(0, 6)}.mp4"` }),
        };
      }));
      return json({ edits: out });
    }
    // Approve (the couple sees it) or take the approval back
    if (m === "POST" && (r = p.match(/^\/api\/admin\/edits\/([0-9a-f-]{36})\/approve$/))) {
      const ed = await editById(env, r[1]);
      if (ed.status === "draft") throw new HttpError(409, "הסרטון עוד לא מוכן");
      const b = await readJson(req).catch(() => ({}));
      const body = b && b.undo ? { status: "waiting", approved_at: null } : { status: "approved", approved_at: new Date().toISOString() };
      await db(env, "PATCH", `edits?id=eq.${ed.id}`, { body });
      return json({ status: body.status });
    }
    // Reject an edit: removes the file and the row
    if (m === "DELETE" && (r = p.match(/^\/api\/admin\/edits\/([0-9a-f-]{36})$/))) {
      const ed = await editById(env, r[1]);
      if (ed.r2_key) await env.VIDEOS.delete([ed.r2_key, ed.r2_key + ".json"]);
      await db(env, "DELETE", `edits?id=eq.${ed.id}`);
      return json({ ok: true });
    }

    // ---- Music library (R2 music/<event type>/<mood>/<file>) used by the auto-edit ----
    if (m === "GET" && p === "/api/admin/music") {
      const out = []; let cursor;
      do {
        const r2l = await env.VIDEOS.list({ prefix: "music/", cursor, limit: 1000 });
        r2l.objects.forEach((o) => out.push({ path: o.key.slice(6), size: o.size }));
        cursor = r2l.truncated ? r2l.cursor : null;
      } while (cursor);
      // ?urls=1: download links too (for the auto-edit pipeline)
      if (url.searchParams.get("urls")) for (const t of out) t.url = await presignR2(env, "GET", "music/" + t.path, 6 * 3600);
      return json({ tracks: out });
    }
    if (m === "POST" && p === "/api/admin/music/upload") {
      const b = await readJson(req);
      const path = musicPath(b.path);
      if (!path) throw new HttpError(400, "מבנה לא תקין. צריך: סוג אירוע/אווירה/קובץ שמע");
      return json({ uploadUrl: await presignR2(env, "PUT", "music/" + path, 3600) });
    }
    if (m === "DELETE" && p === "/api/admin/music") {
      const path = musicPath(url.searchParams.get("path"));
      if (!path) throw new HttpError(400, "נתיב לא תקין");
      await env.VIDEOS.delete("music/" + path);
      return json({ ok: true });
    }

    // System check: Supabase + presigned upload to R2, server-side (no CORS involved)
    // Paste the GitHub key here (checked against GitHub before it is kept)
    if (m === "POST" && p === "/api/admin/settings/github-token") {
      const b = await readJson(req);
      const tok = String(b.token || "").trim();
      if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(tok)) throw new HttpError(400, "זה לא נראה כמו מפתח GitHub (מתחיל ב־github_pat_)");
      const st = await githubCheck(tok, env);
      if (st !== "ok") throw new HttpError(400, st);
      await env.VIDEOS.put("config/github-token", tok, { httpMetadata: { contentType: "text/plain" } });
      return json({ ok: true });
    }
    if (m === "GET" && p === "/api/admin/selftest") {
      const out = { supabase: null, schema: null, r2Put: null, r2Head: null, cors: null };
      try { await db(env, "GET", "events?select=id&limit=1"); out.supabase = "ok"; } catch (e) { out.supabase = String(e.message).slice(0, 300); }
      try {
        await db(env, "GET", "events?select=raw_backed_up_at,raw_purged_at&limit=1");
        await db(env, "GET", "invitees?select=id&limit=1");
        out.schema = "ok";
      } catch (e) { out.schema = String(e.message).slice(0, 300); }
      const key = `selftest/${Date.now()}.txt`;
      try {
        const u = await presignR2(env, "PUT", key, 300);
        const res = await fetch(u, { method: "PUT", body: "vishare selftest", headers: { "content-type": "text/plain" } });
        out.r2Put = res.ok ? "ok" : `${res.status}: ${(await res.text()).slice(0, 400)}`;
        const h = await env.VIDEOS.head(key);
        out.r2Head = h ? "ok" : "missing";
        // Preflight as a browser on vishare.co.il would send it
        const pre = await fetch(u, { method: "OPTIONS", headers: {
          origin: url.origin, "access-control-request-method": "PUT", "access-control-request-headers": "content-type" } });
        out.cors = pre.headers.get("access-control-allow-origin") ? "ok" : `missing (status ${pre.status})`;
        await env.VIDEOS.delete(key);
      } catch (e) { out.r2Put = out.r2Put || String(e.message).slice(0, 300); }
      // Auto-edit start key
      try {
        const tok = await githubToken(env);
        out.github = tok ? await githubCheck(tok, env) : "חסר מפתח GitHub";
      } catch (e) { out.github = String(e.message).slice(0, 200); }
      return json(out);
    }

    // Remove a video (e.g. inappropriate content)
    if (m === "DELETE" && (r = p.match(/^\/api\/admin\/videos\/([0-9a-f-]{36})$/))) {
      const [v] = await db(env, "GET", `videos?id=eq.${r[1]}&select=*`);
      if (!v || v.status === "deleted") throw new HttpError(404, "הסרטון לא נמצא");
      await env.VIDEOS.delete(v.r2_key);
      await db(env, "PATCH", `videos?id=eq.${v.id}`, { body: { status: "deleted", deleted_at: new Date().toISOString() } });
      return json({ ok: true });
    }
  }

  throw new HttpError(404, "לא נמצא");
}

/* ---------------- helpers ---------------- */

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readJson(req) {
  try { return await req.json(); } catch { throw new HttpError(400, "בקשה לא תקינה"); }
}

async function db(env, method, path, { body } = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      // New-style secret keys (sb_secret_…) go only in `apikey`; legacy service_role JWTs also as Bearer.
      ...(String(env.SUPABASE_SERVICE_KEY).startsWith("sb_") ? {} : { authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }),
      "content-type": "application/json",
      prefer: "return=representation",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const t = await res.text();
    if (res.status === 409) throw new HttpError(409, "כבר קיים");
    throw new Error(`Supabase ${res.status}: ${t}`);
  }
  return res.status === 204 ? [] : res.json();
}

async function eventBySlug(env, slug) {
  const [ev] = await db(env, "GET", `events?slug=eq.${encodeURIComponent(slug)}&select=*`);
  if (!ev) throw new HttpError(404, "האירוע לא נמצא. בדקו את הלינק");
  return ev;
}
async function eventById(env, id) {
  const [ev] = await db(env, "GET", `events?id=eq.${id}&select=*`);
  if (!ev) throw new HttpError(404, "האירוע לא נמצא");
  return ev;
}

function publicEvent(ev) {
  return {
    slug: ev.slug, coupleNames: ev.couple_names, eventType: ev.event_type,
    eventDate: ev.event_date, venue: ev.venue, uploadClosesAt: ev.upload_closes_at, open: isOpen(ev),
    rawDeleteAt: rawDeleteAt(ev), rawPurgedAt: ev.raw_purged_at || null,
  };
}
function rawDeleteAt(ev) {
  return new Date(new Date(ev.upload_closes_at).getTime() + RAW_KEEP_DAYS * 864e5).toISOString();
}

export async function purgeRaw(env, now = Date.now()) {
  const evs = await db(env, "GET", "events?raw_backed_up_at=not.is.null&raw_purged_at=is.null&select=*");
  const done = [];
  for (const ev of evs) {
    if (new Date(rawDeleteAt(ev)).getTime() > now) continue;
    const vids = await db(env, "GET", `videos?event_id=eq.${ev.id}&status=in.(uploaded,pending)&select=id,r2_key`);
    for (let i = 0; i < vids.length; i += 1000) await env.VIDEOS.delete(vids.slice(i, i + 1000).map((v) => v.r2_key));
    if (vids.length) await db(env, "PATCH", `videos?event_id=eq.${ev.id}&status=in.(uploaded,pending)`, { body: { status: "purged", deleted_at: new Date(now).toISOString() } });
    await db(env, "PATCH", `events?id=eq.${ev.id}`, { body: { raw_purged_at: new Date(now).toISOString() } });
    done.push({ slug: ev.slug, deleted: vids.length });
  }
  return done;
}
function isOpen(ev) { return new Date(ev.upload_closes_at).getTime() > Date.now(); }

async function eventFromCoupleAuth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!tok) throw new HttpError(401, "הלינק לא תקין. בקשו מ־LOCO לינק חדש");
  const [ev] = await db(env, "GET", `events?couple_token_hash=eq.${await sha256(tok)}&select=*`);
  if (!ev) throw new HttpError(401, "הלינק לא תקין או שהוחלף. בקשו מ־LOCO לינק חדש");
  return ev;
}
async function guestFromAuth(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!tok) throw new HttpError(401, "צריך להיכנס לאירוע מחדש");
  const [g] = await db(env, "GET", `guests?token_hash=eq.${await sha256(tok)}&select=*`);
  if (!g) throw new HttpError(401, "צריך להיכנס לאירוע מחדש");
  return g;
}
async function autoeditPending(env) {
  const now = Date.now(), out = [];
  const since = new Date(now - 7 * 864e5).toISOString(), until = new Date(now).toISOString();
  const closed = await db(env, "GET", `events?upload_closes_at=lt.${until}&upload_closes_at=gt.${since}&raw_purged_at=is.null&select=id,slug`);
  const reqs = []; let cursor;
  do {
    const l = await env.VIDEOS.list({ prefix: "autoedit-requests/", cursor, limit: 1000 });
    reqs.push(...l.objects.map((o) => o.key)); cursor = l.truncated ? l.cursor : null;
  } while (cursor);
  const reqSlugs = reqs.map((k) => k.slice("autoedit-requests/".length).replace(/\.json$/, ""));
  const slugs = [...new Set([...closed.map((e) => e.slug), ...reqSlugs])];
  for (const slug of slugs) {
    const [ev] = await db(env, "GET", `events?slug=eq.${encodeURIComponent(slug)}&select=id,slug,raw_purged_at`);
    if (!ev || ev.raw_purged_at) continue;
    const vids = await db(env, "GET", `videos?event_id=eq.${ev.id}&status=eq.uploaded&select=id`);
    if (!vids.length) continue;
    const eds = await db(env, "GET", `edits?event_id=eq.${ev.id}&select=status,created_at`);
    const recentDraft = eds.some((e) => e.status === "draft" && now - Date.parse(e.created_at) < 2 * 3600e3); // still running
    if (recentDraft) continue;
    let options = null;
    if (reqSlugs.includes(slug)) {
      const o = await env.VIDEOS.get(`autoedit-requests/${slug}.json`);
      options = o ? JSON.parse(await o.text()) : {};
      const failed = eds.filter((e) => e.status === "draft" && Date.parse(e.created_at) > Date.parse(options.requestedAt || 0)).length;
      if (failed >= 3) continue;
    } else {
      if (eds.some((e) => e.status !== "draft")) continue;            // already has an edit
      if (eds.filter((e) => e.status === "draft").length >= 3) continue;
      options = {};
    }
    out.push({ slug, videos: vids.length, ...options });
  }
    return out;
}

// Start the GitHub editing job now (secret GITHUB_TOKEN: fine-grained token, this repo, Actions read & write).
// Without the token, nothing happens here and GitHub's own hourly schedule is the fallback.
// The GitHub key: the Worker secret GITHUB_TOKEN, or (when Cloudflare's dashboard won't save it) the one pasted
// in the admin page, kept in the private bucket at config/github-token and never sent back to a browser.
async function githubToken(env) {
  if (env.GITHUB_TOKEN) return String(env.GITHUB_TOKEN).trim();
  const k = Object.keys(env).find((x) => x.replace(/\s+/g, "").toUpperCase() === "GITHUB_TOKEN");
  if (k) return String(env[k]).trim();
  try { const o = await env.VIDEOS.get("config/github-token"); return o ? (await o.text()).trim() : ""; } catch { return ""; }
}
async function githubCheck(token, env) {
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO || "studiomatan-prog/vishare"}/actions/workflows/autoedit-scheduled.yml`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "vishare-worker" } });
  return res.ok ? "ok" : res.status === 401 ? "המפתח לא תקין (401): צריך ליצור מפתח חדש" : `למפתח אין גישה ל־vishare / Actions (${res.status})`;
}
async function startAutoedit(env) {
  const token = await githubToken(env);
  if (!token) return false;
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO || "studiomatan-prog/vishare"}/actions/workflows/autoedit-scheduled.yml/dispatches`, {
    method: "POST", body: JSON.stringify({ ref: "main" }),
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "vishare-worker", "content-type": "application/json" },
  });
  return res.status === 204;
}

// One empty R2 object per browser and step (idempotent, no race): stats/<slug>/<step>/<browser id>
async function markVisitor(env, slug, step, v) {
  if (!v || !/^[a-z0-9]{8,40}$/.test(v)) return;
  const key = `stats/${slug}/${step}/${v}`;
  try { if (!(await env.VIDEOS.head(key))) await env.VIDEOS.put(key, "", { customMetadata: { at: new Date().toISOString() } }); } catch {}
}
async function countPrefix(env, prefix) {
  let n = 0, cursor;
  do { const l = await env.VIDEOS.list({ prefix, cursor, limit: 1000 }); n += l.objects.length; cursor = l.truncated ? l.cursor : null; } while (cursor);
  return n;
}

async function editById(env, id) {
  const [e] = await db(env, "GET", `edits?id=eq.${id}&select=*`);
  if (!e) throw new HttpError(404, "הסרטון הערוך לא נמצא");
  return e;
}
async function ownVideo(env, guest, id) {
  const [v] = await db(env, "GET", `videos?id=eq.${id}&guest_id=eq.${guest.id}&select=*`);
  if (!v || v.status === "deleted") throw new HttpError(404, "הסרטון לא נמצא");
  return v;
}
function requireAdmin(req, env) {
  const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const want = String(env.ADMIN_TOKEN || "").trim(); // tolerate a pasted trailing space/newline
  if (!want || tok !== want) throw new HttpError(401, "אין הרשאה");
}

// "<event type>/<mood>/<file>.mp3|wav|m4a|aac|ogg|flac", no "..", no empty parts
function musicPath(raw) {
  const parts = String(raw || "").replace(/\\/g, "/").split("/").map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 3 || parts.some((s) => s === "." || s === ".." || s.length > 150)) return null;
  if (!/\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(parts[2])) return null;
  return parts.join("/");
}
function normPhone(p) {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("972")) d = "0" + d.slice(3);
  return /^0\d{8,9}$/.test(d) ? d : null;
}
function extFor(type, name) {
  const fromName = String(name || "").split(".").pop().toLowerCase();
  if (/^(mp4|mov|m4v|webm|3gp|avi|mkv)$/.test(fromName)) return fromName;
  return type.includes("quicktime") ? "mov" : type.includes("webm") ? "webm" : "mp4";
}
// Default: uploads close two days after the event at 20:00 Israel time (18:00 UTC in winter)
function closeTimeFor(dateStr) {
  const d = new Date(`${dateStr}T18:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2);
  return d.toISOString();
}
function randomToken(bytes = 24) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
