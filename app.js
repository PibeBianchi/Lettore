/* Lettore per iPhone: apre i pacchetti .lettore esportati dal Lettore PDF e li legge seguendo il testo.
   Tutto resta sul telefono (IndexedDB): niente account, niente server, funziona anche offline. */
"use strict";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (t) => { t = Math.max(0, Math.floor(t || 0)); const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* spazio pieno: pazienza */ } },
};
function toast(msg, ms = 2200) {
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), ms);
}

/* ============================================================ archivio (IndexedDB) */
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open("lettore", 1);
      r.onupgradeneeded = () => { r.result.createObjectStore("books", { keyPath: "id" }); r.result.createObjectStore("files"); };
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async tx(stores, mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction(stores, mode);
      let out;
      Promise.resolve(fn(t)).then((v) => (out = v));
      t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  books() { return this.tx(["books"], "readonly", (t) => this.req(t.objectStore("books").getAll())); },
  book(id) { return this.tx(["books"], "readonly", (t) => this.req(t.objectStore("books").get(id))); },
  file(key) { return this.tx(["files"], "readonly", (t) => this.req(t.objectStore("files").get(key))); },
  putFile(key, blob) { return this.tx(["files"], "readwrite", (t) => { t.objectStore("files").put(blob, key); }); },
  putBook(b) { return this.tx(["books"], "readwrite", (t) => { t.objectStore("books").put(b); }); },
  async del(id) {
    const b = await this.book(id);
    await this.tx(["books", "files"], "readwrite", (t) => {
      t.objectStore("books").delete(id);
      for (const c of b?.book.chapters || []) t.objectStore("files").delete(id + "/" + c.file);
      t.objectStore("files").delete(id + "/copertina.png");
      t.objectStore("files").delete(id + "/libro.pdf");
      t.objectStore("files").delete(id + "/ink.json");
    });
  },
};

/* ============================================================ importazione del pacchetto .lettore */
function busy(msg, p) {
  $("#busy").hidden = msg == null;
  if (msg != null) { $("#busyMsg").textContent = msg; $("#busyBar").style.width = Math.round((p || 0) * 100) + "%"; }
}

window.LettoreBusy = (m, p) => busy(m, p);
async function importFile(file) {
  busy("Apro il pacchetto…", 0);
  try {
    const files = await unzipStream(file, (p) => busy("Copio l'audio sul telefono…", p * 0.9));
    const j = files["libro.json"];
    if (!j) throw new Error("Questo file non è un pacchetto del Lettore.");
    const book = JSON.parse(await j.text());
    if (book.format !== "lettore-telefono") throw new Error("Formato non riconosciuto.");
    busy("Salvo…", 0.92);
    let size = 0;
    for (const [name, blob] of Object.entries(files)) {
      if (name === "libro.json") continue;
      const type = name.endsWith(".m4a") ? "audio/mp4" : name.endsWith(".png") ? "image/png" : name.endsWith(".pdf") ? "application/pdf" : "";
      const b = type ? new Blob([blob], { type }) : blob;
      size += b.size;
      await DB.putFile(book.id + "/" + name, b);
    }
    const old = await DB.book(book.id);
    await DB.putBook({ id: book.id, title: book.title, book, added: Date.now(), size });
    if (!old) {               // primo arrivo: segnalibri e punto di lettura del PC
      store.set("bm:" + book.id, book.bookmarks || []);
      const ch = book.chapters.findIndex((c) => c.items.some((it) => it.id === book.cursor && it.a != null));
      if (ch >= 0) store.set("pos:" + book.id, { ch, t: book.chapters[ch].items.find((it) => it.id === book.cursor).a });
    }
    try { await navigator.storage?.persist?.(); } catch (e) { /* facoltativo */ }
    busy(null);
    toast(old ? "Libro aggiornato" : "Libro aggiunto");
    await showLibrary();
  } catch (e) {
    busy(null);
    alert("Non riesco ad aprire il file: " + (e.message || e));
  }
}

/* Decompressione a pezzi: anche un pacchetto di qualche centinaio di MB non riempie la memoria del telefono. */
function unzipStream(file, onProgress) {
  return new Promise(async (resolve, reject) => {
    const out = {}, parts = {}, pending = new Set();
    let done = false, read = 0;
    const finish = () => { if (done && pending.size === 0) resolve(out); };
    const uz = new fflate.Unzip((f) => {
      parts[f.name] = []; pending.add(f.name);
      f.ondata = (err, chunk, final) => {
        if (err) return reject(err);
        parts[f.name].push(chunk);
        if (final) { out[f.name] = new Blob(parts[f.name]); delete parts[f.name]; pending.delete(f.name); finish(); }
      };
      f.start();
    });
    uz.register(fflate.UnzipInflate);
    try {
      const reader = file.stream().getReader();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) { uz.push(new Uint8Array(0), true); break; }
        uz.push(value); read += value.length; onProgress(read / file.size);
      }
      done = true; finish();
    } catch (e) { reject(e); }
  });
}

/* ============================================================ ripasso distanziato
   Ogni domanda ascoltata entra nel mazzo del libro e torna nei giorni giusti: chi la sa la rivede sempre più
   in là (1, 3, 7, 14, 30, 60 giorni), chi non la sa la rivede domani. Con una data d'esame l'intervallo non
   supera il 20% circa dei giorni che mancano (Cepeda e altri 2008), così tutto è ripassato prima della prova. */
const Review = {
  STEPS: [1, 3, 7, 14, 30, 60],
  deck(id) { return store.get("deck:" + id, {}); },
  save(id, d) { store.set("deck:" + id, d); },
  day(t = Date.now()) { const d = new Date(t); d.setHours(4, 0, 0, 0); return d.getTime(); },
  cap(id) {
    const ex = store.get("exam:" + id, "");
    if (!ex) return Infinity;
    const days = (Date.parse(ex + "T12:00:00") - Date.now()) / 864e5;
    return days > 0 ? Math.max(1, Math.round(days * 0.2)) : Infinity;
  },
  seen(id, qid) {
    const d = this.deck(id);
    if (!d[qid]) { d[qid] = { box: 0, due: this.day() + 864e5, n: 0, ok: 0 }; this.save(id, d); }
  },
  answer(id, qid, ok) {
    const d = this.deck(id), c = d[qid] || { box: 0, n: 0, ok: 0 };
    c.box = ok ? Math.min(this.STEPS.length - 1, (c.n ? c.box + 1 : 1)) : 0;
    const gap = ok ? Math.min(this.STEPS[c.box], this.cap(id)) : 1;
    c.due = this.day() + gap * 864e5; c.n += 1; c.ok += ok ? 1 : 0; c.last = Date.now();
    d[qid] = c; this.save(id, d);
  },
  due(id) { const d = this.deck(id), now = Date.now(); return Object.keys(d).filter((q) => d[q].due <= now).map(Number); },
};

/* domanda e risposta di un id, dal libro */
function qaOf(book, qid) {
  for (const c of book.chapters) {
    const ex = c.extra || [];
    const q = ex.find((x) => x.id === qid);
    if (!q) continue;
    const a = q.k === "prequestion" ? { t: q.answer || "" } : ex.find((x) => x.id === qid + 1);
    return { q, a, chapter: c.title };
  }
  return null;
}

let RV = null;      // sessione di ripasso in corso
async function openReview(id) {
  const rec = await DB.book(id);
  if (!rec) return;
  const list = Review.due(id).map((q) => ({ qid: q, ...qaOf(rec.book, q) })).filter((x) => x.q);
  if (!list.length) { toast("Niente da ripassare oggi 🎉"); return; }
  RV = { id, list, i: 0, ok: 0, again: [] };
  showCard();
  openSheet("#revSheet");
}
function showCard() {
  const c = RV.list[RV.i];
  $("#revCount").textContent = `${RV.i + 1} di ${RV.list.length}`;
  $("#revChapter").textContent = c.chapter;
  $("#revQ").textContent = c.q.t;
  $("#revA").textContent = c.a?.t || "";
  $("#revA").hidden = true; $("#revShow").hidden = false; $("#revJudge").hidden = true;
}
$("#revShow").onclick = () => { $("#revA").hidden = false; $("#revShow").hidden = true; $("#revJudge").hidden = false; };
document.querySelectorAll("#revJudge button").forEach((b) => (b.onclick = () => {
  const c = RV.list[RV.i], ok = b.dataset.ok === "1";
  Review.answer(RV.id, c.qid, ok);
  if (ok) RV.ok++; else RV.again.push(c);
  RV.i++;
  if (RV.i < RV.list.length) return showCard();
  if (RV.again.length) {              // quelle sbagliate si riprovano subito, una volta, prima di chiudere
    RV.list = RV.again; RV.again = []; RV.i = 0;
    toast("Riproviamo quelle che non sapevi");
    return showCard();
  }
  closeSheets();
  toast(`Ripasso finito: ${RV.ok} giuste al primo colpo`);
  if (!$("#libView").hidden) showLibrary();
}));

/* ============================================================ libreria */
async function showLibrary() {
  stopPlayback();
  $("#readView").hidden = true; $("#libView").hidden = false;
  const books = (await DB.books()).sort((a, b) => (store.get("opened:" + b.id, 0) - store.get("opened:" + a.id, 0)) || b.added - a.added);
  $("#libEmpty").hidden = books.length > 0;
  $("#libList").innerHTML = books.map((b) => {
    const total = b.book.chapters.reduce((s, c) => s + c.dur, 0);
    const pos = store.get("pos:" + b.id, { ch: 0, t: 0 });
    const done = b.book.chapters.slice(0, pos.ch).reduce((s, c) => s + c.dur, 0) + (pos.t || 0);
    const p = total ? Math.min(1, done / total) : 0;
    const due = Review.due(b.id).length;
    return `<button class="book" data-id="${esc(b.id)}"><img src="icon-192.png" alt=""><div style="flex:1;min-width:0">
      <div class="bt">${esc(b.title)}</div>${due ? `<span class="due" data-rev="${esc(b.id)}">${due} da ripassare oggi</span>` : ""}<div class="bs">${b.book.chapters.length} ${b.book.chapters.length === 1 ? "capitolo" : "capitoli"} · ${fmt(total)} · ${Math.round(p * 100)}% ascoltato</div>
      <div class="bp"><i style="width:${p * 100}%"></i></div></div></button>`;
  }).join("");
  document.querySelectorAll(".book").forEach((el) => (el.onclick = (e) => {
    const r = e.target.closest("[data-rev]");
    if (r) openReview(r.dataset.rev); else openBook(el.dataset.id);
  }));
  try {
    const e = await navigator.storage?.estimate?.();
    if (e) $("#storageInfo").textContent = `Spazio usato: ${(e.usage / 1e6).toFixed(0)} MB`;
  } catch (e) { /* facoltativo */ }
}
$("#addBtn").onclick = $("#addBtn2").onclick = () => $("#fileIn").click();
$("#fileIn").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) importFile(f); };

/* ============================================================ lettura */
const R = {
  id: null, book: null, ch: 0, audio: new Audio(), url: null, timed: [], byId: new Map(),
  cur: null, playing: false, pausedAt: 0, speed: store.get("speed", 1), raf: 0,
  sleep: { mode: 0, until: 0 }, wl: { id: null, spans: null, on: -1 }, userScrollUntil: 0,
};
R.audio.preload = "auto";

async function openBook(id) {
  const rec = await DB.book(id);
  if (!rec) return;
  R.id = id; R.book = rec.book;
  store.set("opened:" + id, Date.now());
  $("#libView").hidden = true; $("#readView").hidden = false;
  $("#bookTitle").textContent = rec.title;
  applyColors(R.book.colors || {});
  render();
  closePages();
  $("#pagesBtn").hidden = !R.book.pdf;
  const pos = store.get("pos:" + id, { ch: 0, t: 0 });
  await loadChapter(Math.min(pos.ch || 0, R.book.chapters.length - 1), pos.t || 0);
  updateUi(true);
  if (R.book.pdf && store.get("pagesView:" + id, false)) openPages();
}

/* ============================================================ vista Pagine (PDF originale + Apple Pencil) */
let Pages = null;
async function openPages() {
  const blob = await DB.file(R.id + "/libro.pdf");
  if (!blob) { toast("Questo pacchetto non contiene il PDF: riesportalo dal PC"); return; }
  busy("Apro le pagine…", 0.3);
  try {
    Pages = Pages || await import("./pages.js");
    $("#scroller").hidden = true; $("#pagesHost").hidden = false;
    $("#pagesBtn").classList.add("on");
    R.pages = true;
    store.set("pagesView:" + R.id, true);
    await Pages.open({ host: $("#pagesHost"), blob, id: R.id, book: R.book, db: DB, title: R.book.title });
    busy(null);
    const it = R.byId.get(R.cur)?.it;
    if (it) Pages.follow(it);
  } catch (e) {
    busy(null); closePages(); store.set("pagesView:" + R.id, false);
    alert("Non riesco ad aprire le pagine: " + (e.message || e));
  }
}
function closePages() {
  if (Pages) Pages.close();
  R.pages = false;
  $("#scroller").hidden = false; $("#pagesHost").hidden = true;
  $("#pagesBtn").classList.remove("on");
}
$("#pagesBtn").onclick = () => {
  if (R.pages) { closePages(); store.set("pagesView:" + R.id, false); updateUi(true); } else openPages();
};
$("#backBtn").onclick = () => showLibrary();

function applyColors(c) {
  const hexA = (h, a) => { const n = parseInt((h || "").slice(1), 16); return isNaN(n) ? null : `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
  if (c.key) document.documentElement.style.setProperty("--key", hexA(c.key, matchMedia("(prefers-color-scheme: dark)").matches ? 0.26 : 0.38));
  if (c.imp) document.documentElement.style.setProperty("--imp", c.imp);
}

function render() {
  const html = [], bms = new Set(store.get("bm:" + R.id, []));
  R.byId = new Map(); R.timedAll = [];
  const judge = (q) => `<div class="judge" data-q="${q.id}"><button data-ok="1">La sapevo</button><button data-ok="0">Non la sapevo</button></div>`;
  const qa = (q, a, withJudge) => `<div class="qa"><div class="q" data-id="${q.id}">${esc(q.t)}</div>` +
    (a ? `<div class="a" ${a.id != null ? `data-id="${a.id}"` : ""}><button>Mostra la risposta</button><span>${esc(a.t)}</span></div>` : "") +
    (withJudge ? judge(q) : "") + "</div>";
  R.book.chapters.forEach((c, ci) => {
    html.push(`<section data-ch="${ci}">`);
    let para = null;
    const closeP = () => { if (para !== null) { html.push("</p>"); para = null; } };
    const ex = c.extra || [];
    const pre = ex.filter((x) => x.k === "prequestion");
    const preCard = pre.length ? `<div class="card study"><div class="label">Prima di ascoltare: prova a rispondere</div>${pre.map((q) => qa(q, { t: q.answer || "" }, false)).join("")}</div>` : "";
    let preDone = !preCard;
    const mids = new Map();
    for (const q of ex.filter((x) => x.k === "mquestion")) {
      if (!mids.has(q.after)) mids.set(q.after, []);
      mids.get(q.after).push(q);
    }
    const midCard = (list) => `<div class="card study mid"><div class="label">Una domanda veloce</div>${list.map((q) => qa(q, ex.find((x) => x.id === q.id + 1), true)).join("")}</div>`;
    for (const it of c.items) {
      if (it.a != null) R.byId.set(it.id, { ch: ci, it });
      if (it.k === "heading" || it.k === "subheading") {
        closeP();
        const tag = it.k === "heading" ? "h2" : "h3";
        html.push(`<${tag} data-id="${it.id}">${esc(it.t)}</${tag}>`);
        if (!preDone && it.k === "heading") { html.push(preCard); preDone = true; }
        continue;
      }
      if (it.p !== para) { closeP(); html.push("<p>"); para = it.p; }
      const cls = ["s"];
      if (it.i === 2) cls.push("imp2"); else if (it.i === 1) cls.push("imp1");
      if (bms.has(it.id)) cls.push("bm");
      html.push(`<span class="${cls.join(" ")}" data-id="${it.id}">${esc(it.t)}</span> `);
      if (mids.has(it.id)) { closeP(); html.push(midCard(mids.get(it.id))); mids.delete(it.id); }
    }
    closeP();
    for (const rest of mids.values()) html.push(midCard(rest));
    if (!preDone) html.push(preCard);
    for (const it of ex) R.byId.set(it.id, { ch: ci, it });
    const sum = ex.find((x) => x.k === "summary");
    if (sum) {
      const terms = (c.terms || []).length ? `<div class="terms">${c.terms.map((t) => `<span>${esc(t)}</span>`).join("")}</div>` : "";
      html.push(`<div class="card" data-id="${sum.id}"><div class="label">Ripasso</div><p>${esc(sum.t)}</p>${terms}</div>`);
    }
    const qs = ex.filter((x) => x.k === "question");
    if (qs.length) {
      html.push(`<div class="card"><div class="label">Domande di ripasso</div>`);
      for (const q of qs) {
        const a = ex.find((x) => x.id === q.id + 1);
        html.push(qa(q, a, true));
      }
      html.push("</div>");
    }
    const deep = ex.filter((x) => x.k === "deep");
    if (deep.length) {
      html.push(`<div class="card deep"><div class="label">Approfondimenti</div>` + deep.map((d) =>
        `<div class="qa"><div class="q">${esc(d.title || "")}</div><p data-id="${d.id}">${esc(d.t)}</p>` +
        (d.url ? `<div class="src">Fonte: <a href="${esc(d.url)}" target="_blank" rel="noopener">Wikipedia</a></div>` : "") + "</div>").join("") + "</div>");
    }
    html.push("</section>");
  });
  $("#text").innerHTML = html.join("");
  R.wl = { id: null, spans: null, on: -1 };
}

/* Tappe: un capitolo lungo si divide in pezzi da 8–12 minuti, sempre all'inizio di un paragrafo.
   Pezzi brevi con una fine chiara aiutano a restare concentrati e a fare pause al momento giusto. */
const STAGE = 600, STAGE_MIN = 14 * 60;
function stagesOf(ci) {
  const c = R.book.chapters[ci], dur = c.dur || 0;
  c._st = c._st || null;
  if (c._st) return c._st;
  if (dur < STAGE_MIN) return (c._st = [0, dur]);
  const n = Math.round(dur / STAGE);
  const starts = [];                                       // inizi di paragrafo (o di titolo)
  let para = null;
  for (const it of c.items) {
    if (it.a == null) continue;
    if (it.k !== "text" || it.p !== para) starts.push(it.a);
    if (it.k === "text") para = it.p;
  }
  const cuts = [0];
  for (let k = 1; k < n; k++) {
    const target = (k * dur) / n;
    let best = null;
    for (const s of starts) if (s > cuts[cuts.length - 1] + 300 && Math.abs(s - target) <= 180 && (best == null || Math.abs(s - target) < Math.abs(best - target))) best = s;
    if (best == null) {                                    // paragrafo lunghissimo: si taglia tra due frasi
      for (const it of c.items) if (it.a != null && it.a > cuts[cuts.length - 1] + 300 && (best == null || Math.abs(it.a - target) < Math.abs(best - target))) best = it.a;
    }
    if (best != null && best < dur - 300) cuts.push(best);
  }
  cuts.push(dur);
  return (c._st = cuts);
}
function stageAt(t) {
  const st = stagesOf(R.ch);
  let k = 0;
  while (k < st.length - 2 && t >= st[k + 1] - 0.05) k++;
  return { k, n: st.length - 1, t0: st[k], t1: st[k + 1] };
}
function drawStages() {
  const st = stagesOf(R.ch), dur = st[st.length - 1] || 1;
  $("#bar").querySelectorAll(".tick").forEach((x) => x.remove());
  for (const s of st.slice(1, -1)) {
    const i = document.createElement("b"); i.className = "tick"; i.style.left = (s / dur) * 100 + "%"; $("#bar").appendChild(i);
  }
}

/* frasi con audio di un capitolo, in ordine di tempo */
function timedOf(ci) {
  const out = [];
  for (const [id, v] of R.byId) if (v.ch === ci) out.push(v.it);
  return out.sort((a, b) => a.a - b.a);
}

async function loadChapter(ci, t = 0, play = false) {
  R.ch = ci;
  R.timed = timedOf(ci);
  const c = R.book.chapters[ci];
  $("#chapTitle").textContent = c.title;
  R.stage = -1;
  drawStages();
  const blob = await DB.file(R.id + "/" + c.file);
  if (!blob) { toast("Audio del capitolo mancante: reimporta il pacchetto"); return; }
  if (R.url) URL.revokeObjectURL(R.url);
  R.url = URL.createObjectURL(blob);
  R.audio.src = R.url;
  R.audio.playbackRate = R.speed;
  await new Promise((res) => { R.audio.onloadedmetadata = res; R.audio.onerror = res; setTimeout(res, 4000); });
  try { R.audio.currentTime = t; } catch (e) { /* si riprova al play */ }
  R.audio.playbackRate = R.speed;
  mediaSession();
  if (play) doPlay();
  updateUi(true);
}

function itemAt(t) {
  const a = R.timed;
  let lo = 0, hi = a.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m].a <= t + 0.02) { k = m; lo = m + 1; } else hi = m - 1; }
  return k >= 0 ? a[k] : a[0];
}

function elFor(id) { return document.querySelector(`#text [data-id="${id}"]`); }

function updateUi(scroll = false) {
  const t = R.audio.currentTime || 0;
  const it = itemAt(t);
  if (it && (it.id !== R.cur || scroll)) {
    const prev = R.cur;
    R.cur = it.id;
    if (prev != null && prev !== it.id) { elFor(prev)?.classList.remove("cur"); wordsOff(); }
    if (it.k === "answer" || it.k === "manswer") Review.seen(R.id, it.id - 1);
    if (it.k === "prequestion") Review.seen(R.id, it.id);
    const el = elFor(it.id);
    if (el) {
      el.classList.add("cur");
      if (el.classList.contains("a")) el.classList.add("shown");
      if (Date.now() > R.userScrollUntil) {
        const sc = $("#scroller"), r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
        if (scroll || r.top < sr.top + 60 || r.bottom > sr.bottom - 80)
          sc.scrollTo({ top: sc.scrollTop + r.top - sr.top - sc.clientHeight * 0.33, behavior: scroll ? "auto" : "smooth" });
      }
    }
    $("#markBtn").classList.toggle("on", store.get("bm:" + R.id, []).includes(it.id));
    if (R.pages && Pages) Pages.follow(it);
    document.querySelectorAll("#tocList button").forEach((b) => b.classList.toggle("cur", +b.dataset.ch === R.ch));
  }
  if (it && R.wl.id !== it.id) wordsOn(it);
  if (R.wl.spans) {                                  // parola che si sta ascoltando
    const w = R.wl.w;
    let k = -1;
    for (let i = 0; i < w.length; i++) { if (w[i][0] <= t + 0.03) k = i; else break; }
    if (k >= 0 && t > w[k][1] + 0.35) k = -1;
    if (k !== R.wl.on) { R.wl.spans[R.wl.on]?.classList.remove("on"); R.wl.spans[k]?.classList.add("on"); R.wl.on = k; }
  }
  const sg = stageAt(t);
  if (sg.k !== R.stage) {
    if (R.stage >= 0 && sg.k === R.stage + 1 && R.playing) toast(`Tappa ${R.stage + 1} di ${sg.n} completata`, 2500);
    R.stage = sg.k;
    const c = R.book.chapters[R.ch];
    $("#chapTitle").textContent = sg.n > 1 ? `${c.title} · tappa ${sg.k + 1} di ${sg.n}` : c.title;
  }
  R.stageEnd = sg.n > 1 && sg.k < sg.n - 1 ? sg.t1 : null;
  const dur = R.book.chapters[R.ch].dur || R.audio.duration || 1;
  $("#barFill").style.width = Math.min(100, (t / dur) * 100) + "%";
  $("#tNow").textContent = fmt(t);
  $("#tLeft").textContent = "-" + fmt((dur - t) / R.speed);
}

function wordsOff() {
  const el = R.wl.el;
  if (el && el.dataset.txt != null) { el.textContent = el.dataset.txt; delete el.dataset.txt; }
  R.wl = { id: null, spans: null, on: -1 };
}
function wordsOn(it) {
  wordsOff();
  R.wl.id = it.id;
  if (!store.get("followWord", true) || !it.w) return;
  const el = elFor(it.id);
  if (!el || !el.matches(".s, h2, h3")) return;
  const text = el.textContent, toks = text.trim().split(/\s+/);
  if (toks.length !== it.w.length) return;
  el.dataset.txt = text;
  el.innerHTML = toks.map((t) => `<span class="w">${esc(t)}</span>`).join(" ");
  R.wl = { id: it.id, el, spans: el.querySelectorAll(".w"), w: it.w, on: -1 };
}

function loop() {
  updateUi();
  checkSleep();
  if (R.playing) R.raf = requestAnimationFrame(loop);
}
let saveT = 0, statT = 0;
/* minuti di ascolto per giorno (per le statistiche) */
function countListening() {
  const now = Date.now();
  if (statT && R.playing && now - statT < 5000) {
    const k = "stat:" + R.id, st = store.get(k, {}), day = new Date().toISOString().slice(0, 10);
    st[day] = (st[day] || 0) + (now - statT) / 1000;
    store.set(k, st);
  }
  statT = R.playing ? now : 0;
}
R.audio.ontimeupdate = () => {
  countListening();
  if (Date.now() - saveT > 2000) { saveT = Date.now(); savePos(); }
  if (document.hidden) { updateUi(); checkSleep(); }      // schermo spento: niente animazioni, ma il timer conta
};
R.audio.onended = async () => {
  savePos();
  if (R.sleep.mode === -1 || R.sleep.mode === -2) { setSleep(0); doPause(); toast("Fine del capitolo: lettura in pausa 🌙"); return; }
  if (R.ch + 1 < R.book.chapters.length) await loadChapter(R.ch + 1, 0, true);
  else { doPause(); toast("Fine del libro 🎉"); }
};
function savePos() { if (R.id) store.set("pos:" + R.id, { ch: R.ch, t: R.audio.currentTime || 0 }); }

async function doPlay() {
  if (!R.id) return;
  const cur = R.byId.get(R.cur)?.it;
  if (R.pausedAt && Date.now() - R.pausedAt > 30000 && cur) R.audio.currentTime = cur.a;   // pausa lunga: da inizio frase
  R.pausedAt = 0;
  R.audio.playbackRate = R.speed;
  try { await R.audio.play(); } catch (e) { toast("Tocca di nuovo ▶︎"); return; }
  R.playing = true; document.body.classList.add("playing");
  cancelAnimationFrame(R.raf); loop();
}
function doPause() {
  R.audio.pause(); R.playing = false; R.pausedAt = Date.now();
  document.body.classList.remove("playing"); savePos(); updateUi();
}
function stopPlayback() { if (R.playing) doPause(); }
$("#playBtn").onclick = () => (R.playing ? doPause() : doPlay());

async function seekItem(id, play) {
  const v = R.byId.get(id);
  if (!v) return;
  if (v.ch !== R.ch) await loadChapter(v.ch, v.it.a, play ?? R.playing);
  else { R.audio.currentTime = v.it.a; if (play) doPlay(); }
  R.userScrollUntil = 0;
  updateUi(true);
}
function stepSentence(dir) {
  const t = R.audio.currentTime || 0, it = itemAt(t);
  let k = R.timed.indexOf(it);
  if (dir < 0 && it && t - it.a > 1.5) k += 1;          // come i lettori audio: prima torna a inizio frase
  k += dir;
  if (k < 0 && R.ch > 0) { const p = timedOf(R.ch - 1); return seekItem(p[p.length - 1].id); }
  if (k >= R.timed.length && R.ch + 1 < R.book.chapters.length) return seekItem(timedOf(R.ch + 1)[0].id);
  k = Math.max(0, Math.min(R.timed.length - 1, k));
  seekItem(R.timed[k].id);
}
$("#prevBtn").onclick = () => stepSentence(-1);
$("#nextBtn").onclick = () => stepSentence(1);

$("#text").addEventListener("click", (e) => {
  const sa = e.target.closest(".a button");
  if (sa) { sa.parentElement.classList.add("shown"); return; }
  const jb = e.target.closest(".judge button");
  if (jb) {
    const box = jb.parentElement, qid = +box.dataset.q;
    Review.answer(R.id, qid, jb.dataset.ok === "1");
    box.innerHTML = jb.dataset.ok === "1" ? "<span>✓ Segnata: la rivedrai più avanti</span>" : "<span>Segnata: torna domani nel ripasso</span>";
    box.closest(".qa").querySelector(".a")?.classList.add("shown");
    return;
  }
  if (e.target.closest("a")) return;
  const el = e.target.closest("[data-id]");
  if (el && R.byId.has(+el.dataset.id)) seekItem(+el.dataset.id);
});
["touchmove", "wheel"].forEach((ev) => $("#scroller").addEventListener(ev, () => { R.userScrollUntil = Date.now() + 5000; }, { passive: true }));

/* barra: tocca o trascina per spostarti nel capitolo */
(() => {
  const bar = $("#bar");
  const seek = (x) => {
    const r = bar.getBoundingClientRect(), dur = R.book.chapters[R.ch].dur || R.audio.duration;
    R.audio.currentTime = Math.max(0, Math.min(1, (x - r.left) / r.width)) * dur;
    R.userScrollUntil = 0; updateUi(true);
  };
  bar.addEventListener("pointerdown", (e) => { bar.setPointerCapture(e.pointerId); seek(e.clientX); });
  bar.addEventListener("pointermove", (e) => { if (e.buttons) seek(e.clientX); });
})();

const SPEEDS = [1, 1.1, 1.25, 1.5, 0.9];
function setSpeed(v) {
  R.speed = v; store.set("speed", v); R.audio.playbackRate = v;
  $("#speedBtn").textContent = String(v).replace(".", ",") + "×";
}
$("#speedBtn").onclick = () => setSpeed(SPEEDS[(SPEEDS.indexOf(R.speed) + 1) % SPEEDS.length]);
setSpeed(SPEEDS.includes(R.speed) ? R.speed : 1);

/* segnalibri */
$("#markBtn").onclick = () => {
  if (R.cur == null) return;
  const bms = new Set(store.get("bm:" + R.id, []));
  const on = !bms.has(R.cur);
  on ? bms.add(R.cur) : bms.delete(R.cur);
  store.set("bm:" + R.id, [...bms]);
  elFor(R.cur)?.classList.toggle("bm", on);
  $("#markBtn").classList.toggle("on", on);
  toast(on ? "Segnalibro aggiunto" : "Segnalibro tolto", 1200);
};

/* timer: ci si ferma sempre a fine frase */
function setSleep(m) {
  R.sleep = { mode: m, until: m > 0 ? Date.now() + m * 60000 : 0 };
  document.querySelectorAll("#sleepSeg button").forEach((b) => b.classList.toggle("on", +b.dataset.v === m));
}
function checkSleep() {
  if (R.sleep.mode === -2 && R.playing && R.stageEnd != null && R.audio.currentTime >= R.stageEnd - 0.25) {
    setSleep(0); doPause();
    try { R.audio.currentTime = R.stageEnd; } catch (e) { /* pazienza */ }
    toast("Fine della tappa: lettura in pausa ☕", 3500); return;
  }
  if (R.sleep.mode > 0 && Date.now() >= R.sleep.until && R.playing) {
    const it = R.byId.get(R.cur)?.it;
    if (!it || R.audio.currentTime >= it.b - 0.05) { setSleep(0); doPause(); toast("Timer: lettura in pausa 🌙", 3000); }
  }
}
document.querySelectorAll("#sleepSeg button").forEach((b) => (b.onclick = () => {
  setSleep(+b.dataset.v);
  const m = +b.dataset.v;
  toast(m === 0 ? "Timer spento" : m === -1 ? "Mi fermo a fine capitolo" : m === -2 ? "Mi fermo a fine tappa" : `Mi fermo tra ${m} minuti, a fine frase`);
}));
setSleep(0);

/* fogli: capitoli, segnalibri, opzioni */
function openSheet(id) { $("#sheetBack").hidden = false; $(id).hidden = false; }
function closeSheets() { $("#sheetBack").hidden = true; document.querySelectorAll(".sheet").forEach((s) => (s.hidden = true)); }
$("#sheetBack").onclick = closeSheets;
$("#tocBtn").onclick = () => {
  $("#tocList").innerHTML = R.book.chapters.map((c, i) =>
    `<button data-ch="${i}" class="${i === R.ch ? "cur" : ""}"><span class="n">${i + 1}</span><span>${esc(c.title)}</span><span class="d">${fmt(c.dur)}</span></button>`).join("");
  document.querySelectorAll("#tocList button").forEach((b) => (b.onclick = async () => {
    closeSheets(); await loadChapter(+b.dataset.ch, 0, R.playing); R.userScrollUntil = 0; updateUi(true);
  }));
  const bms = store.get("bm:" + R.id, []).filter((id) => R.byId.has(id));
  $("#bmHead").hidden = $("#bmList").hidden = !bms.length;
  $("#bmList").innerHTML = bms.map((id) => {
    const t = R.byId.get(id).it.t;
    return `<button data-id="${id}"><span>${esc(t.length > 90 ? t.slice(0, 88) + "…" : t)}</span></button>`;
  }).join("");
  document.querySelectorAll("#bmList button").forEach((b) => (b.onclick = () => { closeSheets(); seekItem(+b.dataset.id); }));
  openSheet("#tocSheet");
};
$("#optBtn").onclick = () => {
  const b = R.book;
  $("#bookInfo").textContent = `${b.chapters.length} capitoli · ${fmt(b.chapters.reduce((s, c) => s + c.dur, 0))} · preparato il ${b.made || "?"}`;
  $("#optWord").checked = store.get("followWord", true);
  $("#examDate").value = store.get("exam:" + R.id, "");
  $("#statInfo").innerHTML = statsHtml(R.id);
  $("#pdfKeysRow").hidden = !R.book.pdf;
  $("#optPdfKeys").checked = localStorage.getItem("pdfKeys") !== "0";
  const n = Review.due(R.id).length, tot = Object.keys(Review.deck(R.id)).length;
  $("#revInfo").textContent = tot ? `${tot} domande nel mazzo, ${n} da ripassare oggi` : "Le domande che ascolti entrano qui";
  openSheet("#optSheet");
};
function statsHtml(id) {
  const st = store.get("stat:" + id, {}), days = Object.keys(st).sort();
  const tot = Object.values(st).reduce((a, b) => a + b, 0);
  const week = days.filter((d) => Date.parse(d) > Date.now() - 7 * 864e5).reduce((a, d) => a + st[d], 0);
  const deck = Review.deck(id), cards = Object.values(deck);
  const answered = cards.filter((c) => c.n), right = cards.reduce((a, c) => a + (c.ok || 0), 0), all = cards.reduce((a, c) => a + (c.n || 0), 0);
  const solid = cards.filter((c) => c.box >= 3).length;
  return `Ascolto: <b>${Math.round(tot / 60)} min</b> in tutto, ${Math.round(week / 60)} negli ultimi 7 giorni<br>` +
    `Domande: ${cards.length} nel mazzo, ${answered.length} provate, ${all ? Math.round(right / all * 100) : 0}% giuste, ${solid} ormai sicure`;
}
async function exportProgress() {
  const id = R.id, book = R.book;
  const data = { format: "lettore-progressi", v: 1, id, title: book.title, at: new Date().toISOString(),
    cursor: R.cur, pos: store.get("pos:" + id, null), bookmarks: store.get("bm:" + id, []),
    deck: Review.deck(id), stats: store.get("stat:" + id, {}), exam: store.get("exam:" + id, "") };
  const name = `progressi ${book.title}.json`.replace(/[\\/:*?"<>|]/g, " ");
  const file = new File([JSON.stringify(data)], name, { type: "application/json" });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$("#progBtn").onclick = () => exportProgress();
$("#examDate").onchange = (e) => { store.set("exam:" + R.id, e.target.value); toast(e.target.value ? "Data d'esame salvata: i ripassi si adattano" : "Data d'esame tolta"); };
$("#revBtn").onclick = () => { closeSheets(); openReview(R.id); };
$("#optWord").onchange = (e) => { store.set("followWord", e.target.checked); wordsOff(); updateUi(); };
function setFont(px) { px = Math.max(15, Math.min(28, px)); store.set("font", px); document.documentElement.style.setProperty("--read-size", px + "px"); }
setFont(store.get("font", 19));
$("#fontMinus").onclick = () => setFont(store.get("font", 19) - 1);
$("#fontPlus").onclick = () => setFont(store.get("font", 19) + 1);
$("#delBtn").onclick = async () => {
  if (!confirm("Eliminare questo libro dal telefono? Sul PC resta.")) return;
  closeSheets(); const id = R.id; stopPlayback(); R.id = null;
  await DB.del(id); localStorage.removeItem("pos:" + id); localStorage.removeItem("bm:" + id);
  showLibrary();
};

/* comandi dalla schermata di blocco e dalle cuffie */
/* Mentre la voce legge la RISPOSTA a una domanda, i tasti delle cuffie servono a dire se la sapevi:
   avanti = la sapevo, indietro = non la sapevo. Un breve suono conferma (due note = sì, una = no). */
let _actx = null;
function beep(ok) {
  try {
    _actx = _actx || new (window.AudioContext || window.webkitAudioContext)();
    const notes = ok ? [880, 1320] : [440];
    notes.forEach((f, i) => {
      const o = _actx.createOscillator(), g = _actx.createGain(), t = _actx.currentTime + i * 0.12;
      o.frequency.value = f; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.15, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1); o.connect(g).connect(_actx.destination); o.start(t); o.stop(t + 0.12);
    });
  } catch (e) { /* senza suono */ }
}
function answerByHeadphones(ok) {
  const it = R.byId.get(R.cur)?.it;
  if (!it || (it.k !== "answer" && it.k !== "manswer")) return false;
  Review.answer(R.id, it.id - 1, ok);
  beep(ok);
  const box = document.querySelector(`.judge[data-q="${it.id - 1}"]`);
  if (box) box.innerHTML = `<span>${ok ? "✓ La sapevi (dalle cuffie)" : "Non la sapevi: torna domani"}</span>`;
  return true;
}

function mediaSession() {
  if (!("mediaSession" in navigator)) return;
  const c = R.book.chapters[R.ch];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: c.title, artist: R.book.title, album: "Lettore",
    artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }],
  });
  const h = {
    play: () => doPlay(), pause: () => doPause(),
    previoustrack: () => (answerByHeadphones(false) || stepSentence(-1)),
    nexttrack: () => (answerByHeadphones(true) || stepSentence(1)),
    seekbackward: () => { R.audio.currentTime = Math.max(0, R.audio.currentTime - 15); },
    seekforward: () => { R.audio.currentTime = R.audio.currentTime + 15; },
    seekto: (d) => { R.audio.currentTime = d.seekTime; },
  };
  for (const [k, f] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, f); } catch (e) { /* non supportato */ } }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { updateUi(true); if (R.playing) { cancelAnimationFrame(R.raf); loop(); } } else savePos(); });
window.addEventListener("pagehide", savePos);

/* app installabile e utilizzabile offline */
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
showLibrary();

$("#optPdfKeys").onchange = (e) => localStorage.setItem("pdfKeys", e.target.checked ? "1" : "0");
