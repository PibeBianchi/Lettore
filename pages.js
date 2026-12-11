/* Vista Pagine: il PDF originale, che segue la voce, con la frase letta evidenziata sulla pagina.
   Con l'Apple Pencil si scrive e si evidenzia; il dito scorre le pagine (sull'iPhone, senza Pencil, scrive
   il dito quando è scelto uno strumento). I tratti restano sul dispositivo e si possono esportare dentro
   il PDF, come annotazioni vere (vettoriali). */
import * as pdfjs from "./lib/pdf.min.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./lib/pdf.worker.min.mjs", import.meta.url).href;

const COLORS = { pen: ["#1d1d1f", "#0a63d6", "#d63a2a"], hl: ["#ffe45c", "#a6f0a0", "#ffb3d1"] };
const WIDTH = { pen: 0.0022, hl: 0.018 };          // spessore, rispetto alla larghezza della pagina
const KEEP = 4;                                     // pagine disegnate tenute in memoria (iPad con 2 GB)

const P = {
  host: null, pdf: null, id: null, book: null, pages: [], ink: {}, undo: [], tool: "hand", color: {},
  text: new Map(), userUntil: 0, curPage: 0, cur: null, pencil: false, rendered: [], obs: null, saveT: 0,
  db: null, onSeek: null,
};

/* ------------------------------------------------------------ testo delle pagine (per trovare le frasi) */
const fold = (s) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
const isAN = (c) => /[a-z0-9]/.test(c);

async function pageText(n) {
  if (P.text.has(n)) return P.text.get(n);
  const page = await P.pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  let norm = "";
  const map = [];                                 // per ogni lettera del testo normalizzato: [voce, posizione]
  const boxes = [];
  tc.items.forEach((it, k) => {
    if (!it.str) { boxes.push(null); return; }
    const t = pdfjs.Util.transform(vp.transform, it.transform);
    const h = Math.hypot(t[2], t[3]) || 10;
    boxes.push({ x: t[4] / vp.width, y: (t[5] - h * 0.85) / vp.height, w: (it.width * 1) / vp.width, h: (h * 1.08) / vp.height, s: it.str });
    const chars = Array.from(it.str);
    let pos = 0;
    for (const ch of chars) {                       // lettera per lettera: gli accenti non spostano le posizioni
      for (const c of fold(ch)) if (isAN(c)) { norm += c; map.push([k, pos]); }
      pos += ch.length;
    }
  });
  const r = { norm, map, boxes, last: 0 };
  P.text.set(n, r);
  return r;
}

/* rettangoli (in frazioni di pagina) della frase `s` sulla pagina n; null se non la trova */
async function findSentence(n, s) {
  const pt = await pageText(n);
  const key = Array.from(fold(s)).filter(isAN).join("");
  if (key.length < 4) return null;
  const head = key.slice(0, Math.min(28, key.length));
  let a = pt.norm.indexOf(head, pt.last > 0 ? pt.last - 1 : 0);
  if (a < 0) a = pt.norm.indexOf(head);
  if (a < 0) return null;
  let b = a + key.length;
  if (key.length > 40) {                         // controlla la fine: se la frase continua alla pagina dopo, si ferma qui
    const tail = key.slice(-16), e = pt.norm.indexOf(tail, a);
    b = e >= 0 && e - a < key.length * 1.3 ? e + tail.length : Math.min(pt.norm.length, a + key.length);
  }
  b = Math.min(b, pt.norm.length);
  pt.last = b;
  return rectsFor(pt, a, b);
}

/* dove cade la lettera i dentro un pezzo di testo, in proporzione alla larghezza vera delle lettere */
let _mctx = null;
function frac(str, i) {
  if (i <= 0) return 0;
  if (i >= str.length) return 1;
  _mctx = _mctx || document.createElement("canvas").getContext("2d");
  _mctx.font = "100px Helvetica, Arial, sans-serif";
  const all = _mctx.measureText(str).width || 1;
  return _mctx.measureText(str.slice(0, i)).width / all;
}

function rectsFor(pt, a, b) {
  const out = [];
  const [k0, i0] = pt.map[a], [k1, i1] = pt.map[b - 1];
  for (let k = k0; k <= k1; k++) {
    const bx = pt.boxes[k];
    if (!bx) continue;
    const s = k === k0 ? frac(bx.s, i0) : 0, e = k === k1 ? frac(bx.s, i1 + 1) : 1;
    out.push({ x: bx.x + bx.w * s, y: bx.y, w: bx.w * (e - s), h: bx.h });
  }
  // rettangoli vicini sulla stessa riga diventano uno solo
  const merged = [];
  for (const r of out) {
    const m = merged[merged.length - 1];
    if (m && Math.abs(m.y - r.y) < r.h * 0.4 && r.x - (m.x + m.w) < 0.02) { const x2 = Math.max(m.x + m.w, r.x + r.w); m.w = x2 - m.x; m.h = Math.max(m.h, r.h); }
    else merged.push({ ...r });
  }
  return merged;
}

/* ------------------------------------------------------------ apertura */
export async function open({ host, blob, id, book, db, onSeek, title }) {
  close();
  P.host = host; P.id = id; P.book = book; P.db = db; P.onSeek = onSeek; P.title = title;
  P.tool = "hand"; P.undo = []; P.text = new Map(); P.rendered = [];
  P.color = { pen: COLORS.pen[0], hl: COLORS.hl[0], ...(JSON.parse(localStorage.getItem("inkColor") || "{}")) };
  P.ink = (await db.file(id + "/ink.json")) || {};
  const data = new Uint8Array(await blob.arrayBuffer());
  P.pdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const first = await P.pdf.getPage(1);
  const v1 = first.getViewport({ scale: 1 });
  host.innerHTML = `<div class="pg-tools" id="pgTools">
      <button data-t="hand" class="on" aria-label="Scorri">✋</button>
      <button data-t="pen" aria-label="Penna"><svg viewBox="0 0 24 24"><path d="M4 20l3.5-1 11-11a2.1 2.1 0 0 0-3-3l-11 11L4 20Z"/></svg></button>
      <button data-t="hl" aria-label="Evidenziatore"><svg viewBox="0 0 24 24"><path d="M9 14l-4 4v2h6l2-2M9 14l7-9 4 4-9 7-2-2Z"/></svg></button>
      <button data-t="erase" aria-label="Gomma"><svg viewBox="0 0 24 24"><path d="M8 20h12M5 15l8-8 5 5-6 6H8l-3-3Z"/></svg></button>
      <span class="pg-colors" id="pgColors"></span>
      <button data-a="undo" aria-label="Annulla"><svg viewBox="0 0 24 24"><path d="M9 7 4 12l5 5M4 12h10a6 6 0 0 1 0 12"/></svg></button>
      <button data-a="export" aria-label="Esporta PDF annotato"><svg viewBox="0 0 24 24"><path d="M12 3v12M7 8l5-5 5 5M5 14v5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/></svg></button>
    </div><div class="pg-scroll" id="pgScroll"></div>`;
  const sc = host.querySelector("#pgScroll");
  P.sc = sc;
  for (let n = 1; n <= P.pdf.numPages; n++) {
    const d = document.createElement("div");
    d.className = "pg";
    d.dataset.n = n;
    d.style.aspectRatio = `${v1.width} / ${v1.height}`;
    d.innerHTML = `<canvas class="pg-c" width="0" height="0"></canvas><div class="pg-hl"></div><canvas class="pg-ink" width="0" height="0"></canvas><span class="pg-n">${n}</span>`;
    sc.appendChild(d);
    P.pages[n] = { el: d, w: v1.width, h: v1.height, rot: 0, drawn: false, scale: 0 };
  }
  // misure vere di tutte le pagine, in sottofondo
  (async () => {
    for (let n = 2; n <= P.pdf.numPages && P.pdf; n++) {
      const pg = await P.pdf.getPage(n), v = pg.getViewport({ scale: 1 });
      if (!P.pages[n]) return;
      if (Math.abs(v.width / v.height - v1.width / v1.height) > 0.01) P.pages[n].el.style.aspectRatio = `${v.width} / ${v.height}`;
    }
  })();
  P.obs = new IntersectionObserver((ents) => {
    for (const e of ents) if (e.isIntersecting) drawPage(+e.target.dataset.n);
  }, { root: sc, rootMargin: "120% 0px" });
  P.pages.forEach((p) => p && P.obs.observe(p.el));
  setupTools();
  setupInk();
  ["touchmove", "wheel"].forEach((ev) => sc.addEventListener(ev, () => { P.userUntil = Date.now() + 6000; }, { passive: true }));
  sc.addEventListener("scroll", () => {
    const r = sc.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height * 0.4)?.closest(".pg");
    if (el) P.visible = +el.dataset.n;
  }, { passive: true });
}

export function close() {
  if (P.obs) P.obs.disconnect();
  if (P.pdf) { try { P.pdf.destroy(); } catch (e) { /* già chiuso */ } }
  P.pdf = null; P.pages = []; P.obs = null; P.cur = null; P.curPage = 0;
  if (P.host) P.host.innerHTML = "";
}

/* ------------------------------------------------------------ disegno delle pagine */
async function drawPage(n) {
  const p = P.pages[n];
  if (!p || !P.pdf) return;
  const cssW = p.el.clientWidth;
  if (!cssW) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (p.drawn && Math.abs(p.cssW - cssW) < 2) return;
  p.drawn = true; p.cssW = cssW;
  const page = await P.pdf.getPage(n);
  const v1 = page.getViewport({ scale: 1 });
  p.w = v1.width; p.h = v1.height; p.rot = v1.rotation;
  let scale = (cssW * dpr) / v1.width;
  const maxPx = 4.2e6;                                       // limite di Safari per le tele: si resta larghi
  if (v1.width * v1.height * scale * scale > maxPx) scale = Math.sqrt(maxPx / (v1.width * v1.height));
  const vp = page.getViewport({ scale });
  const c = p.el.querySelector(".pg-c");
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  try { await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise; } catch (e) { p.drawn = false; return; }
  const ink = p.el.querySelector(".pg-ink");
  ink.width = c.width; ink.height = c.height;
  redrawInk(n);
  P.rendered = P.rendered.filter((x) => x !== n).concat(n);
  while (P.rendered.length > KEEP) {                        // libera le pagine lontane
    const far = P.rendered.sort((a, b) => Math.abs(b - (P.visible || n)) - Math.abs(a - (P.visible || n))).shift();
    const q = P.pages[far];
    if (!q) continue;
    for (const cv of q.el.querySelectorAll("canvas")) { cv.width = 0; cv.height = 0; }
    q.drawn = false;
  }
  if (P.cur && P.cur.pg === n) showSentence(P.cur, false);
}

/* ------------------------------------------------------------ seguire la voce */
export async function follow(it) {
  if (!P.pdf || !it || !it.pg) return;
  P.cur = it;
  await showSentence(it, true);
}

async function showSentence(it, scroll) {
  const n = Math.min(Math.max(1, it.pg), P.pdf.numPages);
  document.querySelectorAll(".pg-hl").forEach((h) => (h.innerHTML = ""));
  let rects = null, page = n;
  try {
    rects = await findSentence(n, it.t);
    if (!rects && n < P.pdf.numPages) { rects = await findSentence(n + 1, it.t); if (rects) page = n + 1; }
  } catch (e) { rects = null; }
  if (P.cur !== it) return;
  const p = P.pages[page];
  if (!p) return;
  const hl = p.el.querySelector(".pg-hl");
  hl.innerHTML = (rects || []).map((r) =>
    `<i style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%"></i>`).join("");
  if (!scroll || Date.now() < P.userUntil) return;
  const sc = P.sc, er = p.el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
  const y = rects && rects.length ? rects[0].y : 0;
  const target = sc.scrollTop + er.top - sr.top + er.height * y - sc.clientHeight * 0.3;
  const vis = er.top + er.height * y;
  if (page !== P.curPage || vis < sr.top + 40 || vis > sr.bottom - 80) sc.scrollTo({ top: Math.max(0, target), behavior: page === P.curPage ? "smooth" : "auto" });
  P.curPage = page;
}

/* ------------------------------------------------------------ strumenti */
function setupTools() {
  const bar = P.host.querySelector("#pgTools");
  const paint = () => {
    bar.querySelectorAll("[data-t]").forEach((b) => b.classList.toggle("on", b.dataset.t === P.tool));
    const cs = P.host.querySelector("#pgColors");
    cs.innerHTML = (P.tool === "pen" || P.tool === "hl") ? COLORS[P.tool].map((c) =>
      `<button class="dot ${P.color[P.tool] === c ? "on" : ""}" data-c="${c}" style="background:${c}" aria-label="Colore"></button>`).join("") : "";
    cs.querySelectorAll(".dot").forEach((d) => (d.onclick = () => {
      P.color[P.tool] = d.dataset.c; localStorage.setItem("inkColor", JSON.stringify(P.color)); paint();
    }));
    P.sc.classList.toggle("drawing", P.tool !== "hand" && !P.pencil);
  };
  bar.querySelectorAll("[data-t]").forEach((b) => (b.onclick = () => { P.tool = b.dataset.t; paint(); }));
  bar.querySelector('[data-a="undo"]').onclick = undo;
  bar.querySelector('[data-a="export"]').onclick = () => exportPdf();
  P.paintTools = paint;
  paint();
}

/* ------------------------------------------------------------ inchiostro */
function setupInk() {
  const sc = P.sc;
  // la Pencil non deve far scorrere la pagina: si ferma lo scorrimento solo per lei (il dito scorre)
  sc.addEventListener("touchstart", (e) => {
    const stylus = [...e.touches].some((t) => t.touchType === "stylus");
    if (stylus && !P.pencil) { P.pencil = true; P.paintTools?.(); }
    if (stylus && P.tool !== "hand") e.preventDefault();
  }, { passive: false });
  sc.addEventListener("touchmove", (e) => {
    if (P.drawing && [...e.touches].some((t) => t.touchType === "stylus")) e.preventDefault();
  }, { passive: false });
  let st = null, pg = null, ctx = null, last = null;
  const pos = (e, el) => { const r = el.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  const canDraw = (e) => P.tool !== "hand" && (e.pointerType === "pen" || e.pointerType === "mouse" || (e.pointerType === "touch" && !P.pencil));
  sc.addEventListener("pointerdown", (e) => {
    if (!canDraw(e)) return;
    const el = e.target.closest(".pg");
    if (!el) return;
    if (e.pointerType === "pen" && !P.pencil) { P.pencil = true; P.paintTools?.(); }
    e.preventDefault();
    pg = +el.dataset.n;
    P.drawing = true;
    try { sc.setPointerCapture(e.pointerId); } catch (x) { /* facoltativo */ }
    const [x, y] = pos(e, el);
    if (P.tool === "erase") { st = { erase: true, removed: [] }; eraseAt(pg, x, y, st); return; }
    st = { t: P.tool, c: P.color[P.tool], w: WIDTH[P.tool], pts: [r4(x), r4(y), r2(e.pressure || 0.5)] };
    const ink = el.querySelector(".pg-ink");
    ctx = ink.getContext("2d");
    last = [x, y];
  });
  sc.addEventListener("pointermove", (e) => {
    if (!st || !P.drawing) return;
    e.preventDefault();
    const el = P.pages[pg].el;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs.length ? evs : [e]) {
      const [x, y] = pos(ev, el);
      if (st.erase) { eraseAt(pg, x, y, st); continue; }
      const dx = x - last[0], dy = y - last[1];
      if (dx * dx + dy * dy < 1e-7) continue;
      st.pts.push(r4(x), r4(y), r2(ev.pressure || 0.5));
      liveSeg(ctx, st, last, [x, y], ev.pressure || 0.5);
      last = [x, y];
    }
  });
  const end = () => {
    if (!st) return;
    P.drawing = false;
    if (st.erase) { if (st.removed.length) { P.undo.push({ pg, removed: st.removed }); save(); } }
    else if (st.pts.length >= 6 || st.t === "pen") {
      (P.ink[pg] = P.ink[pg] || []).push(st);
      P.undo.push({ pg, added: st });
      save();
    }
    const n = pg;
    st = null; pg = null; ctx = null;
    redrawInk(n);
  };
  sc.addEventListener("pointerup", end);
  sc.addEventListener("pointercancel", end);
}
const r4 = (v) => Math.round(v * 1e4) / 1e4, r2 = (v) => Math.round(v * 100) / 100;

function liveSeg(ctx, st, a, b, pr) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  ctx.save();
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  ctx.strokeStyle = st.c;
  ctx.lineWidth = st.w * W * (st.t === "pen" ? 0.6 + pr * 0.8 : 1);
  if (st.t === "hl") { ctx.globalCompositeOperation = "darken"; }
  ctx.beginPath(); ctx.moveTo(a[0] * W, a[1] * H); ctx.lineTo(b[0] * W, b[1] * H); ctx.stroke();
  ctx.restore();
}

function redrawInk(n) {
  const p = P.pages[n];
  if (!p) return;
  const cv = p.el.querySelector(".pg-ink");
  if (!cv.width) return;
  const ctx = cv.getContext("2d"), W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const list = P.ink[n] || [];
  for (const pass of ["hl", "pen"]) {                 // l'evidenziatore sotto, la penna sopra
    for (const s of list) {
      if (s.t !== pass) continue;
      ctx.save();
      ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = s.c;
      if (s.t === "hl") ctx.globalCompositeOperation = "darken";
      const q = s.pts;
      if (s.t === "pen") {                            // spessore che segue la pressione, tratto per tratto
        for (let i = 3; i < q.length; i += 3) {
          ctx.lineWidth = s.w * W * (0.6 + q[i + 2] * 0.8);
          ctx.beginPath();
          const mx0 = i >= 6 ? (q[i - 6] + q[i - 3]) / 2 : q[i - 3], my0 = i >= 6 ? (q[i - 5] + q[i - 2]) / 2 : q[i - 2];
          ctx.moveTo(mx0 * W, my0 * H);
          ctx.quadraticCurveTo(q[i - 3] * W, q[i - 2] * H, ((q[i - 3] + q[i]) / 2) * W, ((q[i - 2] + q[i + 1]) / 2) * H);
          ctx.stroke();
        }
        if (q.length === 3) { ctx.fillStyle = s.c; ctx.beginPath(); ctx.arc(q[0] * W, q[1] * H, s.w * W * 0.6, 0, 7); ctx.fill(); }
      } else {
        ctx.lineWidth = s.w * W;
        ctx.beginPath(); ctx.moveTo(q[0] * W, q[1] * H);
        for (let i = 3; i < q.length; i += 3) ctx.lineTo(q[i] * W, q[i + 1] * H);
        ctx.stroke();
      }
      ctx.restore();
    }
  }
}

function eraseAt(n, x, y, st) {
  const list = P.ink[n] || [];
  const p = P.pages[n], ar = p.h / p.w, rr = 0.012;
  for (let i = list.length - 1; i >= 0; i--) {
    const q = list[i].pts;
    for (let k = 0; k < q.length; k += 3) {
      const dx = q[k] - x, dy = (q[k + 1] - y) * ar;
      if (dx * dx + dy * dy < rr * rr) { st.removed.push(list[i]); list.splice(i, 1); redrawInk(n); break; }
    }
  }
}

function undo() {
  const u = P.undo.pop();
  if (!u) return;
  const list = (P.ink[u.pg] = P.ink[u.pg] || []);
  if (u.added) { const i = list.indexOf(u.added); if (i >= 0) list.splice(i, 1); }
  if (u.removed) list.push(...u.removed);
  redrawInk(u.pg);
  save();
}

function save() {
  clearTimeout(P.saveT);
  const id = P.id, ink = P.ink;
  P.saveT = setTimeout(() => { P.db.putFile(id + "/ink.json", ink).catch(() => {}); }, 400);
}

export function inkCount() { return Object.values(P.ink).reduce((a, l) => a + l.length, 0); }

/* ------------------------------------------------------------ esportazione del PDF annotato */
async function exportPdf() {
  const busy = window.LettoreBusy || (() => {});
  try {
    busy("Preparo il PDF annotato…", 0.05);
    if (!window.PDFLib) await new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = new URL("./lib/pdf-lib.min.js", import.meta.url).href;
      s.onload = res; s.onerror = rej; document.head.appendChild(s);
    });
    const { PDFDocument, rgb, BlendMode, LineCapStyle } = window.PDFLib;
    const blob = await P.db.file(P.id + "/libro.pdf");
    const doc = await PDFDocument.load(await blob.arrayBuffer(), { ignoreEncryption: true });
    const hex = (h) => { const n = parseInt(h.slice(1), 16); return rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
    // evidenziazioni del Lettore (frasi chiave) + tratti
    const keyCol = hex(P.book.colors?.key || "#ffcc00");
    const keyPages = {};
    if (localStorage.getItem("pdfKeys") !== "0") {
      const all = P.book.chapters.flatMap((c) => c.items).filter((it) => it.i === 2 && it.pg);
      let k = 0;
      for (const it of all) {
        const r = await findSentence(it.pg, it.t).catch(() => null);
        if (r) (keyPages[it.pg] = keyPages[it.pg] || []).push(...r);
        if (++k % 20 === 0) busy("Cerco le frasi chiave nel PDF…", 0.05 + 0.6 * k / all.length);
      }
    }
    const pages = doc.getPages();
    const todo = new Set([...Object.keys(P.ink).filter((n) => (P.ink[n] || []).length), ...Object.keys(keyPages)].map(Number));
    let done = 0;
    for (const n of todo) {
      const page = pages[n - 1];
      if (!page) continue;
      const cb = page.getCropBox(), rot = ((page.getRotation().angle % 360) + 360) % 360;
      const vw = rot % 180 ? cb.height : cb.width, vh = rot % 180 ? cb.width : cb.height;
      // da coordinate della pagina mostrata (u, v in 0..1, dall'alto) a coordinate PDF
      const at = (u, v) => {
        let a = u, b = v;
        if (rot === 90) { a = v; b = 1 - u; } else if (rot === 180) { a = 1 - u; b = 1 - v; } else if (rot === 270) { a = 1 - v; b = u; }
        return [cb.x + a * cb.width, cb.y + (1 - b) * cb.height];
      };
      for (const r of keyPages[n] || []) {
        const [x0, y0] = at(r.x, r.y + r.h), [x1, y1] = at(r.x + r.w, r.y);
        page.drawRectangle({ x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0),
          color: keyCol, opacity: 0.38, blendMode: BlendMode.Multiply });
      }
      const list = (P.ink[n] || []).slice().sort((a, b) => (a.t === "hl" ? 0 : 1) - (b.t === "hl" ? 0 : 1));
      for (const s of list) {
        const q = s.pts;
        const pts = [];
        for (let i = 0; i < q.length; i += 3) pts.push(at(q[i], q[i + 1]));
        if (pts.length === 1) pts.push([pts[0][0] + 0.01, pts[0][1]]);
        const avgP = q.filter((_, i) => i % 3 === 2).reduce((a, b) => a + b, 0) / Math.max(1, q.length / 3);
        const w = s.w * vw * (s.t === "pen" ? 0.6 + avgP * 0.8 : 1);
        // un percorso SVG relativo all'angolo in alto a sinistra (pdf-lib capovolge l'asse y)
        const ox = Math.min(...pts.map((p) => p[0])), oy = Math.max(...pts.map((p) => p[1]));
        const d = pts.map((p, i) => `${i ? "L" : "M"}${(p[0] - ox).toFixed(2)} ${(oy - p[1]).toFixed(2)}`).join(" ");
        page.drawSvgPath(d, { x: ox, y: oy, borderColor: hex(s.c), borderWidth: w, borderLineCap: LineCapStyle.Round,
          ...(s.t === "hl" ? { borderOpacity: 1, blendMode: BlendMode.Multiply } : {}) });
      }
      done++;
      busy("Scrivo le annotazioni…", 0.65 + 0.3 * done / Math.max(1, todo.size));
    }
    const bytes = await doc.save();
    const name = `${(P.title || "libro").replace(/[\\/:*?"<>|]/g, " ")} - annotato.pdf`;
    const file = new File([bytes], name, { type: "application/pdf" });
    busy(null);
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
    } catch (e) { if (e.name === "AbortError") return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) {
    busy(null);
    alert("Non riesco a preparare il PDF: " + (e.message || e));
  }
}
