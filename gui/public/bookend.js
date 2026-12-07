// gui/public/bookend.js — Bookend mode front end. Talks to gui/bookend.js.
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const api = async (url, body) => {
    const res = await fetch(url, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }));
    if (!json.success) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const status = (el, msg, kind = "") => { el.textContent = msg; el.className = `be-status ${kind}`; };

  const S = { books: [], id: null, book: null, state: null, render: null, tab: "stitched" };

  // ------------------------------------------------------------- library --

  async function loadLibrary(selectId) {
    const r = await api("/api/bookend/library");
    S.books = r.books;
    if (r.journalDir && !$("be-journal").value) $("be-journal").value = r.journalDir;
    $("be-books").innerHTML = S.books.map((b) => `
      <li data-id="${b.id}" class="${b.id === S.id ? "active" : ""}">
        <span>${esc(b.title)}<br><span class="text-muted" style="font-size:12px">${esc(b.author)}</span></span>
        <span class="meta">${Math.round(b.length / 1000)}k chars<br>${b.shots} shots · ${b.sessions} sess${b.finished ? ' · <span class="done">finished</span>' : ""}</span>
      </li>`).join("") || `<li class="text-muted" style="cursor:default">no books yet</li>`;
    if (selectId) selectBook(selectId);
  }

  $("be-books").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-id]");
    if (li) selectBook(li.dataset.id);
  });

  async function addBook(body, label) {
    status($("be-lib-status"), `reading ${label}…`);
    try {
      const r = await api("/api/bookend/add-book", body);
      status($("be-lib-status"), `added · ${r.book.paragraphs} paragraphs · ${r.book.chapters} chapters`, "ok");
      await loadLibrary(r.book.id);
    } catch (err) { status($("be-lib-status"), err.message, "err"); }
  }
  const readFile = (file) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = no; fr.readAsDataURL(file); });
  $("be-file").addEventListener("change", async (e) => { const f = e.target.files[0]; if (f) addBook({ name: f.name, data: await readFile(f) }, f.name); });
  const drop = $("be-drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", async (e) => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) addBook({ name: f.name, data: await readFile(f) }, f.name); });
  $("be-path-add").addEventListener("click", () => { const p = $("be-path").value.trim(); if (p) addBook({ path: p }, p.split(/[\\/]/).pop()); });

  // ---------------------------------------------------------- screenshots --

  function scan() {
    const q = new URLSearchParams({ folder: $("be-folder").value.trim(), since: $("be-since").value.trim() || "0000-00-00", until: $("be-until").value.trim() || "9999-99-99", suffix: $("be-suffix").value.trim() });
    localStorage.setItem("bookendScan", JSON.stringify(Object.fromEntries(q)));
    const log = $("be-scan-log");
    log.innerHTML = "";
    const line = (msg, cls = "") => { log.insertAdjacentHTML("beforeend", `<div class="${cls}">${esc(msg)}</div>`); log.scrollTop = log.scrollHeight; };
    $("be-scan").disabled = true;
    $("be-scan-bar").classList.remove("hidden");
    $("be-scan-fill").style.width = "0%";
    const started = Date.now();
    const es = new EventSource(`/api/bookend/scan-stream?${q}`);
    es.onmessage = async (ev) => {
      const d = JSON.parse(ev.data);
      if (d.type === "progress") {
        $("be-scan-fill").style.width = `${(100 * d.value) / d.total}%`;
        line(`${String(d.value).padStart(3)}/${d.total}  ${d.message}`, /no book/.test(d.message) ? "miss" : "hit");
      } else if (d.type === "log") line(d.message);
      else if (d.type === "complete" || d.type === "error") {
        es.close();
        line(d.type === "complete" ? `✓ ${d.message} · ${Math.round((Date.now() - started) / 1000)}s` : `✗ ${d.message}`, d.type === "complete" ? "done" : "err");
        $("be-scan").disabled = false;
        $("be-scan-fill").classList.remove("progress-bar-animated");
        await loadLibrary();
        if (S.id) selectBook(S.id);
      }
    };
    es.onerror = () => { es.close(); $("be-scan").disabled = false; line("✗ connection dropped", "err"); };
  }
  $("be-scan").addEventListener("click", scan);
  try {
    const saved = JSON.parse(localStorage.getItem("bookendScan") || "{}");
    if (saved.folder) $("be-folder").value = saved.folder;
    if (saved.since && saved.since !== "0000-00-00") $("be-since").value = saved.since;
    if (saved.until && saved.until !== "9999-99-99") $("be-until").value = saved.until;
    if (saved.suffix != null) $("be-suffix").value = saved.suffix;
  } catch {}

  // ----------------------------------------------------------------- book --

  async function selectBook(id) {
    const r = await api(`/api/bookend/book/${id}`);
    S.id = id; S.book = r; S.state = r.state;
    // The reveal button belongs to the book that just got saved.
    $("be-reveal").classList.add("hidden");
    status($("be-save-status"), "");
    document.querySelectorAll("#be-books li").forEach((li) => li.classList.toggle("active", li.dataset.id === id));
    $("card-book").classList.remove("hidden");
    $("card-output").classList.remove("hidden");
    $("be-book-title").textContent = r.meta.title;
    status($("be-book-meta"), `${r.meta.author} · ${r.meta.format.toUpperCase()} · ${r.meta.length.toLocaleString()} chars · ${r.state.shots.length} screenshots · ${(r.state.journal || []).length} journal sessions`);
    const cover = $("be-cover");
    cover.onload = () => cover.classList.remove("hidden");
    cover.onerror = () => cover.classList.add("hidden");
    cover.src = `/api/bookend/cover/${id}?t=${Date.now()}`;
    $("be-note-title").value = r.state.noteTitle;
    $("be-began").innerHTML = `<option value="0">Book's first page · 0%</option>` + r.chapters.map((c) => `<option value="${c.offset}">${esc(c.title)} · ${c.pct}%</option>`).join("");
    if (![...$("be-began").options].some((o) => +o.value === r.state.readingStart)) $("be-began").insertAdjacentHTML("beforeend", `<option value="${r.state.readingStart}">custom · ${r.state.readingStart}</option>`);
    $("be-began").value = String(r.state.readingStart);
    // "Ends at" = where the text stops when the book got finished: the
    // chapter AFTER the last one read (Notes, Index) or the book's end.
    const endVal = r.state.readingEnd ?? r.meta.length;
    $("be-ended").innerHTML = `<option value="${r.meta.length}">Book's last page · 100%</option>` + r.chapters.slice(1).map((c) => `<option value="${c.offset}">before ${esc(c.title)} · ${c.pct}%</option>`).join("");
    if (![...$("be-ended").options].some((o) => +o.value === endVal)) $("be-ended").insertAdjacentHTML("beforeend", `<option value="${endVal}">custom · ${endVal}</option>`);
    $("be-ended").value = String(endVal);
    $("be-since-date").value = r.state.since || "";
    $("be-finished").checked = !!r.state.finished;
    $("be-finished-hint").textContent = r.state.finishedDate ? `journal says finished ${r.state.finishedDate}` : "";
    await refresh();
  }

  async function saveState(patch) {
    const r = await api(`/api/bookend/book/${S.id}/state`, patch);
    S.state = r.state;
    await refresh();
  }

  $("be-note-title").addEventListener("change", (e) => saveState({ noteTitle: e.target.value.trim() }));
  $("be-ended").addEventListener("change", (e) => saveState({ readingEnd: +e.target.value }));
  $("be-since-date").addEventListener("change", (e) => saveState({ since: e.target.value.trim() }));
  $("be-began").addEventListener("change", (e) => saveState({ readingStart: +e.target.value }));
  $("be-finished").addEventListener("change", (e) => saveState({ finished: e.target.checked }));

  $("be-journal-import").addEventListener("click", async () => {
    const btn = $("be-journal-import");
    btn.disabled = true; btn.textContent = "Reading…";
    try {
      const r = await api(`/api/bookend/book/${S.id}/journal`, { dir: $("be-journal").value.trim() });
      btn.textContent = `${r.sessions.length} found in ${r.scanned} notes`;
      if (r.finishedDate && !S.state.finished) { $("be-finished-hint").textContent = `journal says finished ${r.finishedDate}`; }
      S.state.journal = r.sessions;
      if (r.noteTitle) { S.state.noteTitle = r.noteTitle; $("be-note-title").value = r.noteTitle; }
    } catch (err) { btn.textContent = err.message; }
    setTimeout(() => { btn.disabled = false; btn.textContent = "Import times"; }, 2500);
  });

  $("be-build").addEventListener("click", async () => {
    const r = await api(`/api/bookend/book/${S.id}/build-sessions`, {});
    S.state = r.state;
    await refresh();
  });

  $("be-add-session").addEventListener("click", () => {
    const today = new Date().toISOString().slice(0, 10);
    const sessions = [...S.state.sessions, { id: `manual-${Date.now()}`, date: today, start: "12:00", end: "", manual: true, edited: true }];
    saveState({ sessions });
  });

  // --------------------------------------------------------------- table --

  const srcClass = (src) => /≈/.test(src) ? "src-guess" : /screenshot|text|page|%|anchor/.test(src) ? "src-anchor" : /next|previous/.test(src) ? "src-chain" : /began|finished/.test(src) ? "src-edge" : "src-split";

  function anchorCell(row, side) {
    const src = side === "from" ? row.fromSource : row.toSource;
    const pct = side === "from" ? row.fromPct : row.toPct;
    const snip = side === "from" ? row.head : "…" + row.tail;
    return `<td class="be-anchor" data-side="${side}">
      <div class="where"><span class="src ${srcClass(src)}">${esc(src)}</span> ${pct}% <button data-act="set">set</button>${/screenshot|text|page|%|anchor/.test(src) ? '<button data-act="clear">clear</button>' : ""}</div>
      <div class="snip">${esc(snip)}</div>
    </td>`;
  }

  function drawTable() {
    const rows = S.render.sessions;
    let lastDate = null;
    $("be-sessions").querySelector("tbody").innerHTML = rows.map((r) => {
      const raw = S.state.sessions.find((s) => s.id === r.id) || {};
      const brk = r.date !== lastDate; lastDate = r.date;
      return `<tr data-id="${esc(r.id)}" class="${brk ? "day-break" : ""}">
        <td><input class="date" data-f="date" value="${esc(r.date)}"></td>
        <td><input data-f="start" value="${esc(raw.start || r.start)}"></td>
        <td><input data-f="end" class="${r.estimatedTime ? "est" : ""}" value="${esc(raw.end || "")}" placeholder="${r.estimatedTime ? "~" + r.end.slice(0, 5) : ""}"></td>
        ${anchorCell(r, "from")}${anchorCell(r, "to")}
        <td><button class="x" data-act="del" title="Remove session">✕</button></td>
      </tr>`;
    }).join("") || `<tr><td colspan="6" class="text-muted">No sessions — scan screenshots or import journal times, then Build sessions.</td></tr>`;
  }

  function patchSession(id, fn) {
    const sessions = S.state.sessions.map((s) => (s.id === id ? { ...fn({ ...s }), edited: true } : s));
    return saveState({ sessions });
  }

  $("be-sessions").addEventListener("change", (e) => {
    const input = e.target.closest("input[data-f]");
    if (!input) return;
    const id = input.closest("tr").dataset.id;
    patchSession(id, (s) => { s[input.dataset.f] = input.value.trim(); return s; });
  });

  $("be-sessions").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const tr = btn.closest("tr");
    const id = tr.dataset.id;
    const act = btn.dataset.act;
    if (act === "del") return saveState({ sessions: S.state.sessions.filter((s) => s.id !== id) });
    const side = btn.closest("td").dataset.side;
    const posKey = side === "from" ? "startPos" : "endPos";
    const srcKey = side === "from" ? "startSource" : "endSource";
    if (act === "clear") return patchSession(id, (s) => { delete s[posKey]; delete s[srcKey]; return s; });
    if (act === "set") {
      const cell = btn.closest("td");
      if (cell.querySelector(".set")) return;
      cell.insertAdjacentHTML("beforeend", `<div class="set"><input placeholder="phrase · 42% · p 118 · p 118/320 · ~guess" autofocus><button data-act="go">ok</button></div><div class="be-status"></div>`);
      const inp = cell.querySelector(".set input");
      inp.focus();
      inp.addEventListener("keydown", (k) => { if (k.key === "Enter") cell.querySelector('[data-act="go"]').click(); if (k.key === "Escape") drawTable(); });
    }
    if (act === "go") {
      const cell = btn.closest("td");
      let v = cell.querySelector(".set input").value.trim();
      const msg = cell.querySelector(".be-status");
      // "~" marks a guess: it pins the split like any anchor but gives way
      // when a screenshot or phrase disagrees with it.
      const guess = /^[~≈?]/.test(v);
      v = v.replace(/^[~≈?]\s*/, "");
      let body, label;
      const pct = v.match(/^(\d+(?:\.\d+)?)\s*%$/), page = v.match(/^p(?:age|g)?\.?\s*(\d+)(?:\s*(?:\/|of)\s*(\d+))?$/i);
      if (pct) { body = { percent: +pct[1] }; label = "%"; }
      else if (page) { body = { page: +page[1], of: page[2] ? +page[2] : undefined }; label = "page"; }
      else { body = { text: v }; label = "text"; }
      if (guess) label = `≈${label}`;
      body.role = side === "from" ? "start" : "end";
      try {
        const r = await api(`/api/bookend/book/${S.id}/locate`, body);
        await patchSession(id, (s) => { s[posKey] = r.pos; s[srcKey] = label; return s; });
      } catch (err) { status(msg, err.message, "err"); }
    }
  });

  // -------------------------------------------------------------- output --

  async function refresh() {
    S.render = await api(`/api/bookend/book/${S.id}/render`);
    const r = S.render;
    status($("be-pace"), `pace ${r.rate.toLocaleString()} chars/min · ${r.rateSource} · ${r.sessions.length} sessions · ${r.days.length} days`);
    $("be-warnings").innerHTML = r.warnings.map((w) => `<li>⚠ ${esc(w)}</li>`).join("");
    drawTable();
    const tabs = [["stitched", "Stitched"], ...[...r.days].reverse().map((d) => [d.date, d.date.slice(5)])];
    if (!tabs.some(([k]) => k === S.tab)) S.tab = "stitched";
    $("be-tabs").innerHTML = tabs.map(([k, label]) => `<button data-k="${k}" class="${k === S.tab ? "active" : ""}">${label}</button>`).join("");
    showTab();
  }

  function showTab() {
    const r = S.render;
    $("be-preview").value = S.tab === "stitched" ? r.stitched : (r.days.find((d) => d.date === S.tab) || {}).markdown || "";
    document.querySelectorAll("#be-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.k === S.tab));
  }
  $("be-tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-k]"); if (b) { S.tab = b.dataset.k; showTab(); } });

  $("be-copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("be-preview").value);
    const b = $("be-copy"); b.textContent = "Copied ✓"; setTimeout(() => (b.textContent = "Copy"), 1400);
  });
  $("be-save").addEventListener("click", async () => {
    try {
      const r = await api(`/api/bookend/book/${S.id}/save`, {});
      // Name only what changed on disk; an unchanged save says so in one line.
      const parts = [];
      parts.push(r.wrote ? "note written" : "note unchanged");
      if (r.cover) parts.push(r.coverWrote ? "cover written (embedded on line 2)" : "cover unchanged");
      parts.push(...r.notes);
      const nothing = !r.wrote && !r.coverWrote && !r.notes.length;
      status($("be-save-status"), nothing ? `already up to date · ${r.file}` : `${parts.join(" · ")} · ${r.file}`, "ok");
      $("be-reveal").classList.remove("hidden");
    } catch (err) { status($("be-save-status"), err.message, "err"); }
  });
  $("be-reveal").addEventListener("click", async () => {
    const b = $("be-reveal");
    try {
      await api(`/api/bookend/book/${S.id}/reveal`, {});
      b.textContent = "Opened ✓";
    } catch (err) { b.textContent = err.message; }
    setTimeout(() => (b.textContent = "Show in Explorer"), 1600);
  });

  loadLibrary().catch((err) => status($("be-lib-status"), err.message, "err"));
})();
