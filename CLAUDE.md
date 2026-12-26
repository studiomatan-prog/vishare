# VISHARE – notes for Claude

Product: wedding/event guests open a link (no app), film the couple, videos upload straight to R2.
After uploads close, an auto-edit pipeline (pilot: one summary video, see below) makes moment videos; LOCO approves before the couple gets them.
Owner: LOCO GROUP (Matan & Jenia). All user-facing text is Hebrew, RTL.

## Stack (no npm dependencies on purpose)
- Cloudflare Worker + static assets (`wrangler.toml`), account 42cc50597bbe48a1e5f80e95fdbb741c, domain vishare.co.il.
- R2 bucket `vishare-videos`; browser uploads via presigned PUT (`worker/src/sigv4.js`, verified against AWS test vector).
- Supabase project `nwtclrujsjwvtlrohdma` (Frankfurt) via PostgREST with the service key. RLS on, no policies; browsers never call Supabase.
- Guest auth: random token kept in localStorage, only its sha256 stored. Re-joining with the same phone creates a new guest (by design: phone alone must not grant access to someone's videos).

## Rules
- Never commit secrets. Secrets: SUPABASE_SERVICE_KEY, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, ADMIN_TOKEN, GITHUB_TOKEN (Worker, or R2 config/github-token); GitHub repo secret ADMIN_TOKEN.
- Run `node test/smoke.mjs` after API changes.
- Guests only ever see their own videos. Guests can always delete their own videos (file is removed from R2).

## Built
Guest page (/e/<slug>), couple page (/couple#token: link+message, WhatsApp share, sign PDF/QR, Excel guest list -> invitees table, all guest videos, edited videos), admin page (/admin: events, create, links + QR, close time, videos by guest, download, delete).
Link funnel (from 25.12.2026): guest page sends an anonymous browser id (localStorage vishare:v, no personal data) with GET /api/events/:slug
and POST /visit {step:"typing"} on the first keystroke in the join form -> empty R2 objects stats/<slug>/{visits,typing}/<id>;
admin drawer "כניסות לקישור" = visitors / started form / joined (guests) / filmed (GET /api/admin/events/:slug/stats).
Supabase note: tables needed explicit `grant ... to service_role` (project created without auto-grant).

## Auto-edit (pilot, built)
`pipeline/autoedit.mjs` (Node + ffmpeg, no deps) runs from GitHub Actions (`.github/workflows/autoedit.yml`, Run workflow with the event slug;
repo secret ADMIN_TOKEN, optional repo variable VISHARE_URL). One summary video per run: clips scored every 0.25s (blurdetect, scene jumps,
brightness), best window per clip, chronological, cuts on the music beat, 1080x1920 (landscape = blurred fill, iPhone HDR tone-mapped),
logo 1s..4s lower-left, loudnorm -14. Style (--transitions cinematic|dynamic|soft|none, admin "גרסה חדשה" select; default cinematic, modelled on LOCO's CapCut reels):
cinematic = shots >= 2.1s, slow 5% push-in per shot, warm film grade (lifted blacks), ~1 in 7 shots B&W, on every second cut dissolve+light leak /
fadewhite+white leak / dissolve / rare fadeblack, some clean cuts get a leak flash; leaks = geq glow from a frame edge at 180x320, screen-blended;
opening title couple names + date (pipeline/title.py, Pillow basic layout with reversed Hebrew, assets/fonts/FrankRuhlLibre.ttf OFL) 0.9s..4.7s;
fade in from black / out to black. dynamic = hard cuts with a 7% zoom punch on the beat
and an xfade (smoothleft/fadewhite/zoomin/circleopen/hblur...) on about every second cut, starting at the beat cut (outgoing shot rendered longer);
soft = dissolve on every cut; into greetings always dissolve. All shots go through one xfade chain (hard cut = 1-frame fade). Music from R2 music/<event type>/<mood> (summary default מרגשים), Envato cuts grouped by name,
cut closest to target length (a cut within ±30% becomes the video length = natural ending). Local test: `--dir clips --music-dir dir --no-upload`.
Upload: POST /api/admin/events/:slug/edits (draft + presigned PUT, report JSON next to the mp4 in R2 with music+clips) -> /ready (waiting)
-> admin card "סרטונים ערוכים": approve (couple sees it) / undo / delete. Per-moment reels (חופה, ריקודים...) not split yet.
Runs by itself: the Worker's hourly cron (:23) and the admin "new version" buttons dispatch `.github/workflows/autoedit-scheduled.yml`
(GitHub fine-grained token, repo vishare, Actions read+write: Worker secret GITHUB_TOKEN, or pasted in admin "בדיקת מערכת" ->
POST /api/admin/settings/github-token -> R2 config/github-token, never returned; Cloudflare's dashboard failed to save the secret for LOCO; GitHub's own :17 schedule is only a fallback, it proved unreliable) -> GET /api/admin/autoedit/pending (uploads closed in the last 7 days,
has videos, no edit yet; or a "גרסה חדשה" request = R2 autoedit-requests/<slug>.json with mood/length/seed, cleared on /ready;
skips while a draft <2h old exists, gives up after 3 failed drafts) -> `autoedit.mjs --auto`. Manual workflow kept for tests.
Which videos after the event (LOCO's rule, planVideos in --auto): a moment (guest's optional tag) with 30+ clips -> its own reel;
more than 10 greetings -> a greetings video (all greetings back to back with their own sound, soft song under, length = the greetings);
no reel -> one general video for the whole event WITHOUT greetings; some reels -> the rest (other moments + untagged) get a general video if 20+.
Clips marked "end with sound" in admin close a video with their own audio (silence trimmed, max 25s each, 45s total), music ducked to 15%. Admin "שינוי סרטונים" per edit: per clip במונטאז'/בסוף עם סאונד/להוציא
-> edit-request {exclude, endSound, musicPath, seed} = same music + seed as that version, only the asked changes. Report options stored with the edit.

## Legal pages (26.12.2026)
public/terms.html (/terms: guest licence, couple ordering, cancellation per consumer law) and public/privacy.html (/privacy) describe what the code really does
(30-day raw retention, no auto-delete of guests/invitees/edits, GitHub artifacts 14 days). Keep them in sync when behaviour changes.
Guest join form shows a consent line linking both; joining = licence for the couple's edits AND for LOCO/VISHARE marketing (owner's decision 26.12.2026), opt-out of a specific video on request. Order form on index.html opens WhatsApp to 972526549971 (Jenia) with the order summary; no online payment yet.
Business details in footers: LOCO GROUP – מתן טורג'מן, מספר עוסק 558148078, גרשום שלום 33, באר שבע.

## Print materials
Every sign generated on the couple page carries LOCO's booking line: BRAND in public/couple.js
(phone 052-6549971, vishare.co.il). Keep it on any new print material.

## Message quota
events.invited_count = how many invitees the couple's package allows (0 = unlimited). Enforced on PUT /api/couple/invitees.

## Retention
Raw guest videos are deleted by the daily cron 30 days after uploads close, ONLY if LOCO marked the event as backed up
(events.raw_backed_up_at). Events, links and edited videos (edits) are never deleted.

## Auto-edit spec (agreed with LOCO, for when the pipeline is built)
- Output: short vertical reels up to ~1 min per moment (חופה, ריקודים, סלואו, צילומי חוץ); greetings video length follows the number of greeters.
- Logo watermark: VISHARE logo only, lower corner, fades in at ~1s, stays ~3s, fades out. Not repeated at the end. Logo: assets/vishare-logo.png (from LOCO's SVG assets/vishare-logo.svg: gradient icon + white wordmark, transparent, for video).
  Fallback all-white: assets/vishare-logo-white.png. Copies in Drive VISHARE/לוגו.
- Music: Envato Elements tracks, organized by event type then mood. LOCO's master copy: OneDrive `VISHARE\שירים\<event type>\<mood>`
  (on Matan's PC: D:\OneDrive\ART\לקוחות\VISHARE\שירים). Mirrored to R2 `music/<event type>/<mood>/` from the admin page (ספריית מוזיקה: pick the שירים folder; unchanged files are skipped).
  Wedding (חתונה) moods: מרגשים = outdoor shoot, first look, getting ready, chuppah; ריקודים; ברכות; סלואו.
  Envato downloads include several cuts of the same track (full, 60s, 30s, 15s, loops...). The pipeline should group
  versions of one track (by filename stem), pick the cut closest to the target reel length, and list the track once for licensing.
  Envato is per-project, so the approval screen must list the tracks used so LOCO can register a license per event.
- Every edit goes to LOCO for approval before the couple gets it.

## Not built yet
WhatsApp Cloud API sending (invite to all invitees not yet sent; end-of-event + morning reminders only to guests who joined; 'video ready'; couple raw-deletion warning) — templates drafted in chat, per-moment reels in the auto-edit (only one summary video now), resumable/multipart uploads.
