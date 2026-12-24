// VISHARE admin (LOCO). Uses /api/admin/* with the ADMIN_TOKEN kept in this browser only.
(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = "vishare:admin";
  let token = ""; try { token = localStorage.getItem(KEY) || ""; } catch {}
  let events = [];
  const ST = { pre: ["לפני האירוע", "st-pre"], open: ["העלאה פתוחה", "st-open"], edit: ["בעריכה", "st-edit"], done: ["נמסר", "st-done"] };

  async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { logout(); throw new Error("הסיסמה לא נכונה"); }
    if (!res.ok) throw new Error(data.error || "משהו לא עבד");
    return data;
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtDate = (d) => d ? new Date(d + "T12:00:00").toLocaleDateString("he-IL", { day: "2-digit", month: "2-digit", year: "numeric" }) : "";
  const fmtDT = (d) => new Date(d).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  function stateOf(e) {
    if (e.status === "done") return "done";
    const today = new Date().toISOString().slice(0, 10);
    if (e.event_date > today) return "pre";
    return new Date(e.upload_closes_at) > new Date() ? "open" : "edit";
  }
  const DAY = 864e5;
  const rawDel = (e) => new Date(new Date(e.upload_closes_at).getTime() + 30 * DAY);
  function rawBadge(e) {
    if (e.raw_purged_at) return ` <span class="pill st-done" title="הסרטונים הגולמיים נמחקו">גולמיים נמחקו</span>`;
    if (!e.raw_backed_up_at && new Date() > new Date(e.upload_closes_at) && rawDel(e) - Date.now() < 7 * DAY)
      return ` <span class="pill st-open" title="הסרטונים הגולמיים לא יימחקו עד שתסמנו גיבוי">צריך גיבוי</span>`;
    return "";
  }
  const pill = (s) => `<span class="pill ${ST[s][1]}">${ST[s][0]}</span>`;
  const guestLink = (slug) => `${location.origin}/e/${slug}`;

  /* ---------- auth ---------- */
  function logout() { token = ""; try { localStorage.removeItem(KEY); } catch {} $("dash").hidden = true; $("logout").hidden = true; $("login").hidden = false; }
  $("logout").onclick = logout;
  $("login").onsubmit = async (e) => {
    e.preventDefault(); token = $("tok").value.trim();
    try { await load(); try { localStorage.setItem(KEY, token); } catch {} } catch (err) { toast(err.message); }
  };

  /* ---------- list ---------- */
  async function load() {
    const r = await api("/api/admin/events");
    events = r.events;
    $("login").hidden = true; $("dash").hidden = false; $("logout").hidden = false;
    const vids = events.reduce((a, e) => a + e.videos, 0), guests = events.reduce((a, e) => a + e.guests, 0);
    $("kpis").innerHTML = [["אירועים", events.length], ["אורחים שצילמו", guests], ["סרטונים", vids]]
      .map(([a, b]) => `<div class="kpi"><span>${a}</span><b>${b}</b></div>`).join("");
    $("rows").innerHTML = events.length ? events.map((e) => `<tr data-slug="${esc(e.slug)}">
      <td class="cname"><strong>${esc(e.couple_names)}</strong><span>${esc(e.event_type)}${e.venue ? " · " + esc(e.venue) : ""}</span></td>
      <td class="num">${fmtDate(e.event_date)}</td><td>${esc(e.package)}</td><td>${pill(stateOf(e))}${rawBadge(e)}</td>
      <td>${fmtDT(e.upload_closes_at)}</td><td class="num">${e.guests}</td><td class="num">${e.videos}</td></tr>`).join("")
      : `<tr><td colspan="7" class="empty">עוד אין אירועים. לחצו על ״אירוע חדש״.</td></tr>`;
    $("rows").querySelectorAll("tr[data-slug]").forEach((tr) => (tr.onclick = () => openEvent(tr.dataset.slug)));
  }

  /* ---------- music library ---------- */
  const AUDIO = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;
  async function loadMusic() {
    const box = $("music-list"); box.innerHTML = "<p class='sub'>טוען…</p>";
    try {
      const { tracks } = await api("/api/admin/music");
      if (!tracks.length) { box.innerHTML = "<p class='sub'>עוד אין שירים בספרייה.</p>"; return tracks; }
      const groups = {};
      tracks.forEach((x) => { const [ev, mood, file] = x.path.split("/"); ((groups[ev] ||= {})[mood] ||= []).push({ file, path: x.path, size: x.size }); });
      box.innerHTML = Object.entries(groups).map(([ev, moods]) => `<div class="guest"><h3>${esc(ev)}</h3>${Object.entries(moods).map(([mood, files]) =>
        `<details><summary style="cursor:pointer;font-weight:700">${esc(mood)} <span class="sub">(${files.length})</span></summary>
          <ul style="margin:6px 0;padding-inline-start:18px">${files.map((f) => `<li style="display:flex;justify-content:space-between;gap:8px"><span style="overflow-wrap:anywhere">${esc(f.file)}</span><button class="btn sm danger" data-mdel="${esc(f.path)}">מחיקה</button></li>`).join("")}</ul></details>`).join("")}</div>`).join("");
      box.querySelectorAll("[data-mdel]").forEach((b) => (b.onclick = async () => {
        if (!confirm("למחוק את השיר מהספרייה?")) return;
        try { await api("/api/admin/music?path=" + encodeURIComponent(b.dataset.mdel), { method: "DELETE" }); toast("נמחק"); loadMusic(); } catch (err) { toast(err.message); }
      }));
      return tracks;
    } catch (err) { box.innerHTML = `<p class="sub">${esc(err.message)}</p>`; return []; }
  }
  $("music").onclick = () => { const o = $("music-out"); o.hidden = !o.hidden; if (!o.hidden) loadMusic(); };
  $("music-in").onchange = async (e) => {
    const files = [...e.target.files].filter((f) => AUDIO.test(f.name)); e.target.value = "";
    const st = $("music-status");
    // webkitRelativePath = "שירים/חתונה/ריקודים/song.mp3" -> keep the last 3 parts
    const items = files.map((f) => ({ f, path: f.webkitRelativePath.split("/").slice(-3).join("/") })).filter((x) => x.path.split("/").length === 3);
    if (!items.length) { st.textContent = "לא נמצאו קבצי שמע במבנה סוג אירוע ← אווירה ← שיר. בחרו את התיקייה 'שירים'."; return; }
    const have = new Map((await loadMusic()).map((x) => [x.path, x.size]));
    const todo = items.filter((x) => have.get(x.path) !== x.f.size);
    if (!todo.length) { st.textContent = `כל ${items.length} השירים כבר בספרייה.`; return; }
    let ok = 0, fail = 0;
    for (const [i, x] of todo.entries()) {
      st.textContent = `מעלה ${i + 1} מתוך ${todo.length}: ${x.path}`;
      try {
        const { uploadUrl } = await api("/api/admin/music/upload", { method: "POST", body: { path: x.path } });
        const res = await fetch(uploadUrl, { method: "PUT", body: x.f, headers: { "content-type": x.f.type || "audio/mpeg" } });
        if (!res.ok) throw 0; ok++;
      } catch { fail++; }
    }
    st.textContent = `הועלו ${ok} שירים` + (fail ? `, ${fail} נכשלו. נסו שוב, רק הם יועלו.` : ".") + (items.length - todo.length ? ` ${items.length - todo.length} כבר היו בספרייה.` : "");
    loadMusic();
  };

  /* ---------- system check ---------- */
  $("selftest").onclick = async () => {
    const box = $("selftest-out"); box.hidden = false; box.innerHTML = "<p class='sub'>בודק…</p>";
    try {
      const r = await api("/api/admin/selftest");
      const row = (n, v) => `<div style="display:flex;justify-content:space-between;gap:12px"><span>${n}</span><b style="color:${v === "ok" ? "var(--ok)" : "var(--pink)"};direction:ltr;overflow-wrap:anywhere">${v === "ok" ? "✓ תקין" : esc(v)}</b></div>`;
      box.innerHTML = "<h2>בדיקת מערכת</h2>" + row("בסיס נתונים (Supabase)", r.supabase) + row("טבלאות מעודכנות (מוזמנים, גיבוי)", r.schema) + row("העלאה ל־R2 (מפתחות)", r.r2Put) + row("הקובץ נשמר ב־R2", r.r2Head) + row("הרשאת דפדפן (CORS)", r.cors) + row("הפעלת עריכה אוטומטית (GitHub)", r.github);
      if (r.github !== "ok") {
        box.insertAdjacentHTML("beforeend", `<div style="display:grid;gap:8px;margin-top:12px;border-top:1px solid var(--line);padding-top:12px">
          <b>מפתח GitHub להפעלת העריכה</b><span class="sub">מדביקים את הקוד מ־GitHub (מתחיל ב־github_pat_). הוא נשמר בצורה מאובטחת ולא יוצג שוב.</span>
          <input id="gh-tok" type="password" dir="ltr" autocomplete="off" placeholder="github_pat_..." style="padding:10px;border:1.5px solid var(--line);border-radius:10px;font:inherit">
          <button class="btn sm" id="gh-save">שמירת מפתח</button></div>`);
        $("gh-save").onclick = async () => {
          try { await api("/api/admin/settings/github-token", { method: "POST", body: { token: $("gh-tok").value } }); toast("המפתח נשמר ועובד ✓"); $("selftest").onclick(); }
          catch (err) { toast(err.message); }
        };
      }
    } catch (err) { box.innerHTML = `<p class="sub">${esc(err.message)}</p>`; }
  };

  /* ---------- new event ---------- */
  $("new").onclick = () => { $("modal").hidden = false; $("n-names").focus(); };
  $("n-cancel").onclick = () => ($("modal").hidden = true);
  $("n-slug").oninput = () => { $("n-slug").value = $("n-slug").value.toLowerCase().replace(/[^a-z0-9-]/g, ""); $("slug-preview").textContent = "vishare.co.il/e/" + ($("n-slug").value || "…"); };
  $("new-form").onsubmit = async (e) => {
    e.preventDefault(); $("n-submit").disabled = true;
    try {
      const r = await api("/api/admin/events", { method: "POST", body: {
        slug: $("n-slug").value, couple_names: $("n-names").value.trim(), event_type: $("n-type").value, event_date: $("n-date").value,
        venue: $("n-venue").value.trim(), package: $("n-pkg").value, invited_count: Number($("n-inv").value || 0) } });
      $("modal").hidden = true; $("new-form").reset();
      await load();
      openEvent(r.event.slug, r.coupleLink);
      toast("האירוע נוצר");
    } catch (err) { toast(err.message === "כבר קיים" ? "הכתובת הזו כבר תפוסה. בחרו כתובת אחרת" : err.message); }
    finally { $("n-submit").disabled = false; }
  };

  /* ---------- event drawer ---------- */
  async function openEvent(slug, freshCoupleLink) {
    const e = events.find((x) => x.slug === slug); if (!e) return;
    const d = $("drawer");
    d.innerHTML = `<div class="dhead"><button class="x" id="dx" aria-label="סגירה">×</button>
      <span class="meta">${esc(e.event_type)} · ${esc(e.package)}</span><h2>${esc(e.couple_names)}</h2>
      <span class="meta">${fmtDate(e.event_date)}${e.venue ? " · " + esc(e.venue) : ""}</span></div>
      <div class="dbody"><p class="empty">טוען…</p></div>`;
    d.hidden = $("scrim").hidden = false; d.scrollTop = 0;
    $("dx").onclick = closeDrawer;
    let data;
    try { data = await api(`/api/admin/events/${slug}/videos`); } catch (err) { d.querySelector(".dbody").innerHTML = `<p class="empty">${esc(err.message)}</p>`; return; }
    const vids = data.videos;
    const byGuest = {};
    vids.forEach((v) => { const k = (v.guest?.name || "אורח") + "|" + (v.guest?.phone || ""); (byGuest[k] ||= []).push(v); });
    const closesLocal = new Date(new Date(e.upload_closes_at).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    d.querySelector(".dbody").innerHTML = `
      <div class="facts"><div class="fact"><b>${Object.keys(byGuest).length}</b><span>אורחים צילמו</span></div><div class="fact"><b>${vids.length}</b><span>סרטונים</span></div><div class="fact"><b>${(vids.reduce((a, v) => a + (v.size || 0), 0) / 1e9).toFixed(2)}</b><span>GB</span></div></div>
      <div class="card"><h2>לינק לאורחים</h2>
        <div class="linkrow"><span>${esc(guestLink(slug))}</span><button class="btn sm ghost" data-copy="${esc(guestLink(slug))}">העתקה</button></div>
        <div class="qr"><div class="box" id="qrbox"></div><div class="acts"><button class="btn sm" id="qr-dl">הורדת QR (PNG)</button></div></div></div>
      <div class="card"><h2>לינק פרטי לזוג</h2>
        ${freshCoupleLink ? `<div class="linkrow"><span>${esc(freshCoupleLink)}</span><button class="btn sm ghost" data-copy="${esc(freshCoupleLink)}">העתקה</button></div><p class="sub">שמרו או שלחו לזוג עכשיו. מטעמי אבטחה הלינק לא נשמר במערכת.</p>`
          : `<p class="sub">הלינק לזוג מוצג רק ברגע שיוצרים אותו. אם הוא הלך לאיבוד, יוצרים חדש. הלינק לאורחים לא מושפע מזה.</p>`}
        <div class="acts"><button class="btn sm ghost" id="new-couple">יצירת לינק חדש לזוג</button></div></div>
      <div class="card"><h2>מועד סגירת ההעלאה</h2>
        <div class="acts"><input type="datetime-local" id="close-at" value="${closesLocal}" style="padding:8px 10px;border:1.5px solid var(--line);border-radius:10px;background:var(--bg)"><button class="btn sm" id="close-save">שמירה</button><button class="btn sm ghost" id="close-now">סגירה עכשיו</button></div></div>
      <div class="card"><h2>פרטי האירוע</h2>
        <div class="fgrid">
          <div class="f full"><label for="ed-names">שמות</label><input id="ed-names" value="${esc(e.couple_names)}"></div>
          <div class="f"><label for="ed-type">סוג</label><select id="ed-type">${["חתונה", "בר מצווה", "בת מצווה", "חינה", "ברית", "אירוע חברה"].concat([e.event_type]).filter((x, i, a) => a.indexOf(x) === i).map((x) => `<option${x === e.event_type ? " selected" : ""}>${esc(x)}</option>`).join("")}</select></div>
          <div class="f"><label for="ed-date">תאריך</label><input id="ed-date" type="date" value="${esc(e.event_date)}"></div>
          <div class="f full"><label for="ed-venue">מקום</label><input id="ed-venue" value="${esc(e.venue || "")}"></div>
          <div class="f"><label for="ed-pkg">חבילה</label><select id="ed-pkg">${["בסיס", "מתקדמת", "פרימיום"].concat([e.package]).filter((x, i, a) => a.indexOf(x) === i).map((x) => `<option${x === e.package ? " selected" : ""}>${esc(x)}</option>`).join("")}</select></div>
        </div>
        <label style="display:flex;gap:8px;align-items:center;font-size:14px"><input type="checkbox" id="ed-move" checked> אם התאריך משתנה, להזיז גם את מועד סגירת ההעלאה בהתאם</label>
        <p class="sub">הלינק לאורחים (vishare.co.il/e/${esc(slug)}) לא משתנה, כדי שלינקים ו־QR שכבר נשלחו ימשיכו לעבוד.</p>
        <div class="acts"><button class="btn sm" id="ed-save">שמירת הפרטים</button></div></div>
      <div class="card"><h2>מכסת הודעות</h2>
        <p class="sub">כמה מוזמנים הזוג יכול להעלות לרשימה ולשלוח להם הודעה. 0 = בלי הגבלה.</p>
        <div class="acts"><input type="number" min="0" id="quota" value="${Number(e.invited_count || 0)}" style="width:120px;padding:8px 10px;border:1.5px solid var(--line);border-radius:10px;background:var(--bg)"><button class="btn sm" id="quota-save">שמירה</button></div></div>
      <div class="card"><h2>גיבוי ומחיקת הגולמיים</h2>${e.raw_purged_at
        ? `<p>הסרטונים הגולמיים נמחקו ב־${fmtDT(e.raw_purged_at)}. האירוע, הלינקים והסרטונים הערוכים נשמרים.</p>`
        : `<p>הסרטונים הגולמיים יימחקו אוטומטית ב־<b>${fmtDT(rawDel(e))}</b>, 30 יום אחרי סגירת ההעלאה.</p>
           ${e.raw_backed_up_at
             ? `<p style="color:var(--ok);font-weight:700">✓ סימנתם שגיביתם (${fmtDT(e.raw_backed_up_at)})</p><div class="acts"><button class="btn sm ghost" id="unbackup">ביטול הסימון</button></div>`
             : `<p class="sub">כל עוד לא סימנתם שגיביתם, שום דבר לא יימחק. הורידו את כל הסרטונים, שמרו אותם, ואז סמנו.</p><div class="acts"><button class="btn sm" id="backup">גיביתי את החומרים</button></div>`}`}
      </div>
      <div class="card" id="funnel-card"><h2>כניסות לקישור</h2><p class="sub">טוען...</p></div>
      <div class="card" id="edits-card"><h2>סרטונים ערוכים</h2><p class="sub">טוען...</p></div>
      <div class="card"><div class="head"><h2>סרטונים</h2>${vids.length ? `<div class="acts"><button class="btn sm" id="dl-all">הורדת הכול</button><button class="btn sm ghost" id="copy-all">העתקת כל הקישורים</button></div>` : ""}</div>
        ${vids.length ? Object.entries(byGuest).map(([k, list]) => { const [n, ph] = k.split("|"); return `<div class="guest"><h3>${esc(n)} <span>${esc(ph)}</span></h3><div class="vids">${list.map((v) => `
          <div class="vid"><video src="${esc(v.url)}#t=0.5" preload="metadata" controls playsinline></video>
            <div class="meta">${v.kind === "greeting" ? '<span class="tag">ברכה</span>' : v.moment ? `<span class="tag">${esc(v.moment)}</span>` : `<span>${new Date(v.createdAt).toLocaleTimeString("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" })}</span>`}
              <span><a href="${esc(v.downloadUrl)}" download>הורדה</a><button data-del="${v.id}">מחיקה</button></span></div></div>`).join("")}</div></div>`; }).join("")
          : `<p class="empty">עוד אין סרטונים באירוע הזה.</p>`}
      </div>`;

    try { new QRCode($("qrbox"), { text: guestLink(slug), width: 130, height: 130, colorDark: "#2A1730", colorLight: "#ffffff", correctLevel: QRCode.CorrectLevel.M }); } catch { $("qrbox").textContent = "QR"; }
    $("qr-dl").onclick = () => {
      const src = $("qrbox").querySelector("canvas");
      if (!src) return toast("ה־QR עוד לא מוכן");
      // Print-ready: 1200px with a white margin
      const c = document.createElement("canvas"); c.width = c.height = 1200; const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, 1200, 1200); g.imageSmoothingEnabled = false; g.drawImage(src, 100, 100, 1000, 1000);
      const a = document.createElement("a"); a.href = c.toDataURL("image/png"); a.download = `vishare-qr-${slug}.png`; a.click();
    };
    d.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => copy(b.dataset.copy)));
    $("new-couple").onclick = async () => {
      if (!confirm("ליצור לינק חדש לזוג?\n\nאם כבר שלחתם לזוג לינק קודם, הוא יפסיק לעבוד.\nהלינק לאורחים לא משתנה.")) return;
      try { const r = await api(`/api/admin/events/${slug}/couple-link`, { method: "POST" }); openEvent(slug, r.coupleLink); } catch (err) { toast(err.message); }
    };
    const saveClose = async (iso) => {
      try { await api(`/api/admin/events/${slug}`, { method: "PATCH", body: { upload_closes_at: iso } }); toast("נשמר"); await load(); openEvent(slug); } catch (err) { toast(err.message); }
    };
    $("close-save").onclick = () => { const v = $("close-at").value; if (v) saveClose(new Date(v).toISOString()); };
    $("close-now").onclick = () => { if (confirm("לסגור את ההעלאה לאירוע עכשיו?")) saveClose(new Date().toISOString()); };
    $("ed-save").onclick = async () => {
      const body = { couple_names: $("ed-names").value.trim(), event_type: $("ed-type").value, event_date: $("ed-date").value, venue: $("ed-venue").value.trim() || null, package: $("ed-pkg").value };
      if (!body.couple_names || !body.event_date) return toast("חסרים שמות או תאריך");
      if (body.event_date !== e.event_date && $("ed-move").checked) {
        const shift = new Date(body.event_date + "T12:00:00Z") - new Date(e.event_date + "T12:00:00Z");
        body.upload_closes_at = new Date(new Date(e.upload_closes_at).getTime() + shift).toISOString();
      }
      try { await api(`/api/admin/events/${slug}`, { method: "PATCH", body }); toast("הפרטים עודכנו"); await load(); openEvent(slug); } catch (err) { toast(err.message); }
    };
    $("quota-save").onclick = async () => {
      try { await api(`/api/admin/events/${slug}`, { method: "PATCH", body: { invited_count: Number($("quota").value || 0) } }); toast("המכסה עודכנה"); await load(); openEvent(slug); } catch (err) { toast(err.message); }
    };
    const markBackup = async (undo) => {
      try { await api(`/api/admin/events/${slug}/backed-up`, { method: "POST", body: { undo } }); toast(undo ? "הסימון בוטל" : "סומן כמגובה"); await load(); openEvent(slug); } catch (err) { toast(err.message); }
    };
    if ($("backup")) $("backup").onclick = () => { if (confirm(`הורדתם ושמרתם את כל ${vids.length} הסרטונים?\n\nהסרטונים הגולמיים יימחקו אוטומטית ב־${fmtDT(rawDel(e))}.`)) markBackup(false); };
    if ($("unbackup")) $("unbackup").onclick = () => markBackup(true);
    d.querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      if (!confirm("למחוק את הסרטון? אי אפשר לשחזר.")) return;
      try { await api(`/api/admin/videos/${b.dataset.del}`, { method: "DELETE" }); toast("נמחק"); await load(); openEvent(slug); } catch (err) { toast(err.message); }
    }));
    loadEdits(slug); loadFunnel(slug);
    const all = $("dl-all");
    if (all) all.onclick = async () => {
      toast(`מוריד ${vids.length} סרטונים. אם הדפדפן שואל, אשרו הורדה של כמה קבצים.`);
      for (const v of vids) { const a = document.createElement("a"); a.href = v.downloadUrl; a.download = v.fileName; document.body.append(a); a.click(); a.remove(); await new Promise((r) => setTimeout(r, 800)); }
    };
    const ca = $("copy-all");
    if (ca) ca.onclick = () => copy(vids.map((v) => v.downloadUrl).join("\n"));
  }
  /* ---------- link funnel: who opened the link, started the form, registered, filmed ---------- */
  async function loadFunnel(slug) {
    const box = $("funnel-card"); if (!box) return;
    try {
      const f = await api(`/api/admin/events/${slug}/stats`);
      const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "–");
      const cell = (n, label, sub) => `<div class="fn"><b>${n}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ""}</div>`;
      box.innerHTML = `<h2>כניסות לקישור</h2>
        <div class="funnel">${cell(f.visitors, "נכנסו לקישור")}${cell(f.typing, "התחילו להירשם", pct(f.typing, f.visitors))}${cell(f.joined, "נרשמו", pct(f.joined, f.visitors))}${cell(f.filmed, "צילמו", pct(f.filmed, f.joined) + " מהנרשמים")}</div>
        <p class="sub">כל טלפון נספר פעם אחת. ${f.visitors && f.joined < f.visitors ? `${f.visitors - f.joined} נכנסו ולא נרשמו${f.typing > f.joined ? `, מתוכם ${f.typing - f.joined} התחילו למלא שם וטלפון ועצרו` : ""}.` : ""} הספירה התחילה ב־25.12.2026.</p>`;
    } catch (err) { box.innerHTML = `<h2>כניסות לקישור</h2><p class="empty">${esc(err.message)}</p>`; }
  }

  /* ---------- edited videos: approve before the couple sees them ---------- */
  async function loadEdits(slug) {
    const box = $("edits-card"); if (!box) return;
    let list;
    try { list = (await api(`/api/admin/events/${slug}/edits`)).edits; } catch (err) { box.innerHTML = `<h2>סרטונים ערוכים</h2><p class="empty">${esc(err.message)}</p>`; return; }
    let pending = null;
    try { pending = (await api(`/api/admin/events/${slug}/edit-request`)).request; } catch {}
    const howTo = `<div class="newver">
        ${pending ? `<p class="sub" style="color:var(--orange);font-weight:700">⏳ ביקשתם גרסה חדשה (${fmtDT(pending.requestedAt)}). היא תופיע כאן בקרוב.</p>`
          : `<p class="sub">הסרטון נוצר לבד בתוך כשעה אחרי שההעלאה נסגרת. רוצים גרסה אחרת? בחרו ולחצו.</p>`}
        <div class="acts">
          <select id="nv-mood"><option value="">מוזיקה: מרגשים</option><option>ריקודים</option><option>סלואו</option><option>ברכות</option></select>
          <select id="nv-tr"><option value="cinematic">סגנון: קולנועי</option><option value="dynamic">מעברים: דינמיים</option><option value="soft">מעברים: עדינים</option><option value="none">בלי מעברים</option></select>
          <select id="nv-len"><option value="45">45 שניות</option><option value="60" selected>דקה</option><option value="90">דקה וחצי</option></select>
          <button class="btn sm" id="nv-go">${pending ? "עדכון הבקשה" : "גרסה חדשה"}</button>
        </div></div>`;
    box.innerHTML = `<h2>סרטונים ערוכים</h2>${list.length ? list.map((x) => `
      <div class="edit">
        <video src="${esc(x.url)}" preload="metadata" controls playsinline></video>
        <div class="einfo">
          <div class="head"><b>${esc(x.moment)}</b>${x.status === "waiting" ? '<span class="pill" style="color:var(--orange,#C96A22);background:rgba(201,106,34,.12)">ממתין לאישור</span>' : '<span class="pill" style="color:var(--ok);background:rgba(46,138,87,.12)">אושר · הזוג רואה</span>'}</div>
          <p class="sub">${x.durationSec ? `${Math.round(x.durationSec)} שניות · ` : ""}${x.clips} שוטים · נוצר ${fmtDT(x.createdAt)}</p>
          ${x.music.length ? `<div class="music"><span>מוזיקה (לרשום רישיון Envato לאירוע הזה):</span>${x.music.map((m) => `<div><b>${esc(m.track)}</b> <small dir="ltr">${esc(m.file || "")}</small></div>`).join("")}</div>` : ""}
          <div class="acts">${x.status === "waiting" ? `<button class="btn sm" data-approve="${x.id}">אישור ושליחה לזוג</button>` : `<button class="btn sm ghost" data-unapprove="${x.id}">ביטול אישור</button>`}
            <a class="btn sm ghost" href="${esc(x.downloadUrl)}" download>הורדה</a>
            <button class="btn sm ghost" data-reject="${x.id}">מחיקה</button>
            <button class="btn sm ghost" data-shots="${x.id}">שינוי סרטונים</button></div>
          <div class="shots" id="shots-${x.id}" hidden></div>
        </div></div>`).join("") : `<p class="empty">עוד אין סרטונים ערוכים.</p>`}${howTo}`;
    $("nv-go").onclick = async () => {
      try { const r = await api(`/api/admin/events/${slug}/edit-request`, { method: "POST", body: { mood: $("nv-mood").value, length: Number($("nv-len").value), transitions: $("nv-tr").value } });
        toast(r.started ? "העריכה התחילה. הגרסה החדשה תופיע כאן בעוד כ־10 דקות" : "התקבל. הגרסה החדשה תופיע כאן בתוך כשעה"); loadEdits(slug); }
      catch (err) { toast(err.message); }
    };
    const act = async (fn, msg) => { try { await fn(); toast(msg); loadEdits(slug); } catch (err) { toast(err.message); } };
    box.querySelectorAll("[data-approve]").forEach((b) => (b.onclick = () => {
      const x = list.find((e) => e.id === b.dataset.approve);
      if (!confirm(`לאשר את "${x.moment}"? הזוג יראה אותו בדף שלו.${x.music.length ? "\n\nלפני כן: לרשום רישיון Envato לאירוע הזה עבור:\n" + x.music.map((m) => "• " + m.track).join("\n") : ""}`)) return;
      act(() => api(`/api/admin/edits/${x.id}/approve`, { method: "POST", body: {} }), "אושר. הזוג רואה את הסרטון");
    }));
    box.querySelectorAll("[data-unapprove]").forEach((b) => (b.onclick = () => act(() => api(`/api/admin/edits/${b.dataset.unapprove}/approve`, { method: "POST", body: { undo: true } }), "האישור בוטל")));
    box.querySelectorAll("[data-shots]").forEach((b) => (b.onclick = () => openShots(slug, list.find((e) => e.id === b.dataset.shots))));
    box.querySelectorAll("[data-reject]").forEach((b) => (b.onclick = () => {
      if (!confirm("למחוק את הסרטון הערוך? אפשר תמיד ליצור חדש.")) return;
      act(() => api(`/api/admin/edits/${b.dataset.reject}`, { method: "DELETE" }), "נמחק");
    }));
  }

  // Per-clip choices for a new version: keep in the montage, end with its own sound, or leave out.
  // Same music and the same choices as this version, so everything else stays as it was.
  async function openShots(slug, x) {
    const el = $(`shots-${x.id}`);
    if (!el.hidden) { el.hidden = true; return; }
    el.hidden = false; el.innerHTML = '<p class="sub">טוען סרטונים...</p>';
    let vids;
    try { vids = (await api(`/api/admin/events/${slug}/videos`)).videos; } catch (err) { el.innerHTML = `<p class="empty">${esc(err.message)}</p>`; return; }
    const o = x.options || {}, excl = new Set(o.exclude || []), end = new Set(x.endSound || []), used = new Set(x.usedClips || []);
    const state = (v) => excl.has(v.id) ? "out" : end.has(v.id) ? "end" : v.kind === "greeting" ? (used.has(v.id) ? "end" : "out") : "in";
    el.innerHTML = `<p class="sub">לכל סרטון בוחרים מה יקרה איתו בגרסה הבאה. "בסוף, עם סאונד" = נכנס בסוף הסרטון עם הקול המקורי שלו.</p>
      <div class="shot-list">${vids.map((v, i) => `
        <div class="shot">
          <video src="${esc(v.url)}#t=1" preload="metadata" controls playsinline></video>
          <div><b>${i + 1}. ${esc(v.guest?.name || "אורח")}</b><small>${v.kind === "greeting" ? "ברכה" : "סרטון"}${used.has(v.id) ? "" : " · לא נכנס לגרסה הזו"}</small>
            <select data-vid="${v.id}">
              ${v.kind === "greeting" ? "" : `<option value="in" ${state(v) === "in" ? "selected" : ""}>במונטאז'</option>`}
              <option value="end" ${state(v) === "end" ? "selected" : ""}>בסוף, עם סאונד</option>
              <option value="out" ${state(v) === "out" ? "selected" : ""}>להוציא</option>
            </select></div>
        </div>`).join("")}</div>
      <div class="acts"><button class="btn sm" id="shots-go-${x.id}">יצירת גרסה עם השינויים</button></div>`;
    $(`shots-go-${x.id}`).onclick = async () => {
      const pick = [...el.querySelectorAll("select[data-vid]")].map((s) => ({ id: s.dataset.vid, v: s.value }));
      const body = {
        exclude: pick.filter((p) => p.v === "out").map((p) => p.id),
        endSound: pick.filter((p) => p.v === "end").map((p) => p.id),
        musicPath: o.musicPath || (x.music[0] && x.music[0].file) || "",
        seed: o.seed !== undefined ? o.seed : "", length: o.length || 60, mood: o.mood || "",
        moment: x.moment, skipMoments: o.skipMoments || [], transitions: o.transitions || "cinematic",
      };
      try { const r = await api(`/api/admin/events/${slug}/edit-request`, { method: "POST", body }); toast(r.started ? "העריכה התחילה. הגרסה החדשה תופיע כאן בעוד כ־10 דקות" : "התקבל. הגרסה החדשה תופיע כאן בתוך כשעה"); loadEdits(slug); }
      catch (err) { toast(err.message); }
    };
  }

  function closeDrawer() { $("drawer").hidden = $("scrim").hidden = true; $("drawer").innerHTML = ""; }
  $("scrim").onclick = closeDrawer;
  document.addEventListener("keydown", (k) => { if (k.key === "Escape") { closeDrawer(); $("modal").hidden = true; } });

  async function copy(t) {
    try { await navigator.clipboard.writeText(t); toast("הועתק"); } catch { prompt("העתיקו:", t); }
  }
  let tt; function toast(t) { const el = $("toast"); el.textContent = t; el.hidden = false; clearTimeout(tt); tt = setTimeout(() => (el.hidden = true), 3200); }

  if (token) load().catch(() => logout()); else logout();
})();
