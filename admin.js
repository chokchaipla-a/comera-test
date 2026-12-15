"use strict";
// ใช้ไฟล์เดียวกันทั้ง Admin ที่คอมหน้างาน และ Admin ออนไลน์ (GitHub Pages ส่งคำสั่งผ่าน Apps Script)
const REMOTE = window.PHOTOBOOTH_REMOTE || null;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tab = "overview", events = [], templates = [], tpl = null, offset = 0, mode = "booth", live = false, token = null, setIds = "";

function el(tag, props = {}, ...children) {  // ใส่ข้อความแบบปลอดภัย ไม่ใช้ innerHTML
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// ---------- ช่องทางส่งคำสั่ง ----------
async function script(payload) {
  const res = await fetch(REMOTE.API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(payload) });
  const data = await res.json();
  if (!data.ok) {
    if (data.auth) { token = null; showLogin(); }
    throw new Error(data.error);
  }
  return data;
}
const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
async function transport(path, body, method) {
  if (!REMOTE) {
    const opts = { method };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers = { "Content-Type": "application/json" }; }
    const res = await fetch("/api/" + path, opts);
    return { status: res.status, type: res.headers.get("content-type") || "", blob: await res.blob() };
  }
  const { id } = await script({ action: "rpc", session: token, method, path: path.replace(/^admin\//, ""), body });
  for (let i = 0; i < 60; i++) {
    await sleep(1500);
    const r = await script({ action: "rpcResult", session: token, id });
    if (r.ready) return { status: r.status, type: r.type, blob: new Blob([bytes(r.data)], { type: r.type }) };
  }
  throw new Error("คอมหน้างานไม่ตอบ ตรวจว่าเปิดโปรแกรมและต่อเน็ตอยู่");
}
async function api(path, body, method) {
  const r = await transport(path, body, method || (body === undefined ? "GET" : "POST"));
  const data = r.type.includes("json") ? JSON.parse(await r.blob.text()) : r.blob;
  if (r.status === 401 && path !== "login") showLogin();
  if (r.status >= 400) throw new Error(typeof data.detail === "string" ? data.detail : "เกิดข้อผิดพลาด");
  return data;
}
// รูปภาพ: ออนไลน์ต้องดึงผ่านคำสั่ง ทำทีละไม่เกิน 2 รูป
const queue = [];
let running = 0;
function setImage(img, path) {
  if (!REMOTE) { img.src = "/api/" + path; return; }
  queue.push([img, path]);
  pump();
}
function pump() {
  while (running < 2 && queue.length) {
    const [img, path] = queue.shift();
    if (!img.isConnected) continue;
    running++;
    api(path).then((blob) => (img.src = URL.createObjectURL(blob))).catch(() => {}).finally(() => { running--; pump(); });
  }
}
const guard = (fn) => async (...args) => { try { await fn(...args); } catch (e) { alert(e.message); } };

// ---------- เข้าสู่ระบบ ----------
function screen(name) { for (const id of ["login", "change", "app"]) $(id).hidden = id !== name; }
function showLogin() { screen("login"); }
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  $("loginError").textContent = "กำลังเข้าสู่ระบบ…";
  try {
    let mustChange = false;
    if (REMOTE) token = (await script({ action: "adminLogin", password: $("pass").value })).session;
    else mustChange = (await api("login", { username: $("user").value, password: $("pass").value })).mustChange;
    $("pass").value = "";
    $("loginError").textContent = "";
    mustChange ? screen("change") : enter();
  } catch (err) { $("loginError").textContent = err.message; }
};
$("changeForm").onsubmit = async (e) => {
  e.preventDefault();
  if ($("newPass").value !== $("newPass2").value) { $("changeError").textContent = "รหัสใหม่ไม่ตรงกัน"; return; }
  try {
    await api("password", { old: $("oldPass").value, new: $("newPass").value });
    e.target.reset();
    showLogin();
    $("loginError").textContent = "เปลี่ยนแล้ว เข้าสู่ระบบด้วยรหัสใหม่";
  } catch (err) { $("changeError").textContent = err.message; }
};
$("logout").onclick = guard(async () => { if (REMOTE) token = null; else await api("logout", {}); showLogin(); });

async function enter() {
  screen("app");
  await openTab(location.hash === "#shoot" ? "shoot" : tab);
}

const TITLES = { overview: "ภาพรวม", photos: "รูปและการปริ้น", shoot: "โหมดช่างภาพ", events: "งาน", templates: "Template", ready: "ตรวจความพร้อม", settings: "ตั้งค่า" };
async function openTab(name) {
  tab = name;
  queue.length = 0;
  $("title").textContent = TITLES[name];
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll("[data-page]").forEach((s) => (s.hidden = s.dataset.page !== name));
  await refreshStatus();
  if (name === "overview") await loadOverview();
  if (name === "photos") { await loadEvents(); await loadPhotos(true); await loadJobs(); }
  if (name === "events") { await loadTemplates(); await loadEvents(); await pickEvent(); }
  if (name === "templates") { await loadTemplates(); pickTemplate(); }
  if (name === "ready") await loadChecks();
  if (name === "settings") await loadSettings();
}
document.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = guard(() => openTab(b.dataset.tab))));

// ---------- สถานะ ----------
async function refreshStatus() {
  if ($("app").hidden) return;
  const s = await api("admin/status");
  mode = s.mode;
  const u = s.uploads;
  const chip = (text, cls) => el("span", { className: "chip " + cls, textContent: "● " + text });
  const camOk = /พร้อม|เชื่อมต่อ digiCamControl แล้ว/.test(s.camera);
  $("chips").replaceChildren(chip(s.camera, camOk ? "ok" : "bad"), chip("ปริ้น: " + s.printer, "ok"),
    chip(`รออัปโหลด ${(u.pending || 0) + (u.error || 0)}`, u.pending || u.error ? "warn" : "ok"));
  if (s.syncError) $("chips").append(el("button", { className: "alt", textContent: "อัปโหลดมีปัญหา: " + s.syncError + " (ลองใหม่)", onclick: guard(() => api("admin/upload/retry", {})) }));
  document.querySelectorAll("[data-mode]").forEach((b) => (b.className = b.dataset.mode === mode ? "gold" : "alt"));
  $("phPanel").hidden = mode !== "photographer";
  $("setCount").textContent = `ชุดนี้ ${s.set.length} ภาพ`;
  if (s.set.join() !== setIds || $("setThumbs").children.length !== s.set.length) {
    setIds = s.set.join();
    $("setThumbs").replaceChildren();
    for (const id of s.set) {
      const img = el("img", { alt: "รูปในชุด" });
      $("setThumbs").append(img);
      setImage(img, `admin/photos/${id}/image?thumb=1`);
    }
  }
  if (!REMOTE && mode === "photographer" && !live) pollLive();
}
setInterval(() => refreshStatus().catch(() => {}), REMOTE ? 15000 : 3000);
setInterval(() => { if (!$("app").hidden && tab === "photos") loadJobs().catch(() => {}); }, REMOTE ? 20000 : 4000);

function pollLive() {
  live = false;
  if (mode !== "photographer" || tab !== "shoot" || $("app").hidden) return;
  const img = $("phLive");
  live = true;
  img.onload = () => setTimeout(pollLive, 150);
  img.onerror = () => setTimeout(pollLive, 1500);
  img.src = "/api/admin/liveview.jpg?t=" + Date.now();
}
document.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = guard(async () => {
  await api("admin/mode", { mode: b.dataset.mode });
  await refreshStatus();
})));
$("phShoot").onclick = guard(async () => {
  $("phShoot").disabled = true;
  try { await api("admin/photographer/shoot", {}); await refreshStatus(); } finally { $("phShoot").disabled = false; }
});
$("phFinish").onclick = guard(async () => {
  const r = await api("admin/photographer/finish", { code: $("oldCode").value });
  $("oldCode").value = "";
  showCode(r);
  await refreshStatus();
});
$("phCancel").onclick = guard(async () => { await api("admin/photographer/cancel", {}); await refreshStatus(); });

function showCode(r) {
  const body = [el("h2", { textContent: r.code }), el("p", { textContent: "PIN " + r.pin })];
  if (r.qr) body.push(el("img", { src: r.qr, alt: "QR ดูรูป" }));
  $("dialogBody").replaceChildren(...body);
  $("dialog").showModal();
}
$("dialogClose").onclick = () => $("dialog").close();

// ---------- ภาพรวม / ความพร้อม ----------
async function loadOverview() {
  const o = await api("admin/overview");
  const stat = (label, value) => el("div", { className: "card" }, el("span", { textContent: label }), el("b", { textContent: value }));
  $("stats").replaceChildren(stat("งานที่เปิดอยู่", o.event || "-"), stat("ถ่ายวันนี้ (ชุด)", o.sessions),
    stat("ปริ้นวันนี้ (แผ่น)", o.sheets), stat("รหัสของงานนี้", o.codes), stat("รออัปโหลด (ไฟล์)", o.waiting));
}
async function loadChecks() {
  $("checks").replaceChildren(el("tr", {}, el("td", { textContent: "กำลังตรวจ…" })));
  const rows = await api("admin/readiness");
  $("checks").replaceChildren(...rows.map((c) => el("tr", {},
    el("td", { className: c.ok ? "ok" : "bad", textContent: c.ok ? "✓ พร้อม" : "✗ ยังไม่พร้อม" }),
    el("td", { textContent: c.name }), el("td", { textContent: c.detail }))));
}
$("recheck").onclick = guard(loadChecks);

// ---------- รูปและการปริ้น ----------
function fill(select, items, value) {
  select.replaceChildren(...items.map(([v, t]) => el("option", { value: v, textContent: t })));
  if (value !== undefined && items.some(([v]) => String(v) === String(value))) select.value = value;
}
async function loadEvents() {
  events = await api("admin/events");
  const items = events.map((e) => [e.id, e.name + (e.active ? " (เปิดอยู่)" : "")]);
  const active = (events.find((e) => e.active) || events[0] || {}).id;
  fill($("photoEvent"), items, $("photoEvent").value || active);
  fill($("eventSelect"), [...items, ["", "+ งานใหม่"]], $("eventSelect").value || active);
}

async function loadPhotos(reset) {
  if (reset) { offset = 0; queue.length = 0; $("photoGrid").replaceChildren(); }
  const view = $("photoKind").value;
  const code = view === "none" ? "none" : $("photoCode").value.trim();
  const limit = REMOTE ? 12 : 60;
  const rows = await api(`admin/photos?event_id=${$("photoEvent").value}&code=${encodeURIComponent(code)}&kind=${view === "main" ? "main" : ""}&offset=${offset}&limit=${limit}`);
  offset += rows.length;
  $("more").hidden = rows.length < limit;
  const kinds = { composite: "ภาพรวม", shot: "ช็อตเดี่ยว", gif: "GIF", photo: "ภาพถ่าย" };
  const uploads = { pending: "รออัปโหลด", done: "ออนไลน์แล้ว", error: "อัปโหลดไม่สำเร็จ", expired: "เกิน 7 วัน" };
  for (const p of rows) {
    const img = el("img", { alt: p.code || "ยังไม่มีรหัส" });
    const copies = el("input", { type: "number", min: 1, max: 20, value: 1, style: "width:64px", ariaLabel: "จำนวนแผ่น" });
    const print = el("div", { className: "line" }, copies, el("button", { className: "gold", style: "flex:1", textContent: "ปริ้น", onclick: guard(async () => {
      await api("admin/print", { photo_id: p.id, copies: Number(copies.value) });
      await loadJobs();
    }) }));
    print.hidden = p.kind === "gif";
    const actions = el("div", { className: "line" },
      el("button", { className: "alt", textContent: "ย้าย", onclick: guard(async () => {
        const target = prompt("ย้ายไปรหัส (เลข 5 หลัก)");
        if (!target) return;
        await api(`admin/photos/${p.id}/assign`, { code: target });
        await loadPhotos(true);
      }) }),
      el("button", { className: "alt", textContent: "QR/PIN", disabled: !p.code, onclick: guard(async () => showCode(await api(`admin/codes/${p.code}/qr`))) }),
      el("button", { className: "danger", textContent: "ลบ", onclick: guard(async () => {
        if (!confirm("ลบรูปนี้? (ถ้าเป็นภาพจากตู้ถ่ายจะลบทั้งชุด)")) return;
        await api(`admin/photos/${p.id}`, undefined, "DELETE");
        await loadPhotos(true);
      }) }));
    $("photoGrid").append(el("div", { className: "tile" }, img, el("b", { textContent: p.code || "ยังไม่มีรหัส" }),
      el("span", { textContent: `${kinds[p.kind]} · ${new Date(p.created_at * 1000).toLocaleString("th-TH")} · ${p.code ? uploads[p.upload] : "ไม่อัปโหลด"}` }),
      print, actions));
    setImage(img, `admin/photos/${p.id}/image?thumb=1`);
  }
}
$("photoSearch").onclick = guard(() => loadPhotos(true));
$("photoEvent").onchange = $("photoKind").onchange = guard(() => loadPhotos(true));
$("more").onclick = guard(() => loadPhotos(false));

async function loadJobs() {
  const jobs = await api("admin/print-jobs");
  const names = { queued: "รอคิว", printing: "กำลังพิมพ์", done: "ส่งเข้าเครื่องปริ้นแล้ว", error: "ผิดพลาด" };
  $("jobs").replaceChildren(...jobs.map((j) => el("tr", {},
    el("td", { textContent: "#" + j.id }), el("td", { textContent: j.code || "-" }), el("td", { textContent: j.copies + " แผ่น" }),
    el("td", { className: j.status === "error" ? "bad" : "", textContent: names[j.status] + (j.error ? ": " + j.error : "") }),
    el("td", {}, el("button", { className: "alt", textContent: "พิมพ์ซ้ำ", onclick: guard(async () => {
      await api("admin/print", { photo_id: j.photo_id, copies: j.copies });
      await loadJobs();
    }) })))));
}

// ---------- งานและรหัส ----------
const currentEvent = () => events.find((e) => String(e.id) === $("eventSelect").value);
async function pickEvent() {
  const e = currentEvent();
  const options = (layout) => [["", "ไม่ใช้รูปแบบนี้"], ...templates.filter((t) => t.layout === layout).map((t) => [t.id, t.name])];
  const first = (layout) => (templates.find((t) => t.layout === layout) || {}).id;
  fill($("eventStrip"), options("strip"), e ? e.strip_template || "" : first("strip"));
  fill($("eventSheet"), options("4x6"), e ? e.sheet_template || "" : first("4x6"));
  $("eventName").value = e ? e.name : "";
  $("eventDate").value = e ? e.date : "";
  $("eventActive").hidden = !e;
  if (e) $("eventActive").textContent = e.active ? "ปิดงาน" : "เปิดงานนี้ที่ตู้ถ่าย";
  const rows = e ? await api(`admin/events/${e.id}/codes`) : [];
  $("codes").replaceChildren(el("tr", {}, el("th", { textContent: `รหัส (${rows.length})` }), el("th", { textContent: "ไฟล์" }), el("th", { textContent: "บนเว็บ" }), el("th")),
    ...rows.map((c) => el("tr", {}, el("td", { textContent: c.code }), el("td", { textContent: c.photos }), el("td", { textContent: c.synced ? "✓" : "รอส่ง" }),
      el("td", {}, el("button", { className: "alt", textContent: "QR/PIN", onclick: guard(async () => showCode(await api(`admin/codes/${c.code}/qr`))) }), " ",
        el("button", { className: "alt", textContent: "ออกใหม่", onclick: guard(async () => {
          if (confirm("QR และ PIN เดิมจะใช้ไม่ได้ ออกใหม่?")) showCode(await api(`admin/codes/${c.code}/reissue`, {}));
        }) })))));
}
$("eventSelect").onchange = guard(pickEvent);
$("eventSave").onclick = guard(async () => {
  const r = await api("admin/events", { id: currentEvent()?.id, name: $("eventName").value, date: $("eventDate").value,
    strip_template: Number($("eventStrip").value) || null, sheet_template: Number($("eventSheet").value) || null });
  await loadEvents();
  $("eventSelect").value = r.id;
  await pickEvent();
  alert("บันทึกแล้ว");
});
$("eventActive").onclick = guard(async () => {
  const e = currentEvent();
  await api(`admin/events/${e.id}/activate`, { active: !e.active });
  await loadEvents();
  await pickEvent();
});
$("eventCover").onchange = guard(async () => {
  const e = currentEvent();
  if (!e) throw new Error("บันทึกงานก่อน");
  const form = new FormData();
  form.append("file", $("eventCover").files[0]);
  await api(`admin/events/${e.id}/cover`, form);
  $("eventCover").value = "";
  alert("ใส่ภาพแล้ว");
});

// ---------- Template ----------
const SIZE = { strip: [600, 1800], "4x6": [1200, 1800] };
async function loadTemplates() {
  templates = await api("admin/templates");
  fill($("tplSelect"), templates.map((t) => [t.id, t.name]), $("tplSelect").value);
}
function pickTemplate() {
  tpl = structuredClone(templates.find((t) => String(t.id) === $("tplSelect").value));
  $("tplName").value = tpl.name;
  $("tplBg").value = tpl.config.bg;
  $("tplColor").value = tpl.config.color;
  $("tplSize").value = tpl.config.title.size;
  $("tplShowTitle").checked = tpl.config.show_title;
  $("tplDim").textContent = "(" + SIZE[tpl.layout].join("×") + " px)";
  setImage($("tplPreview"), `admin/templates/${tpl.id}/preview.jpg?v=${Date.now()}`);
  drawStage();
}
function drawStage() {
  const stage = $("stage"), [w, h] = SIZE[tpl.layout], c = tpl.config;
  stage.className = "stage" + (tpl.layout === "strip" ? " strip" : "") + (tpl.frame ? " framed" : "");
  stage.style.aspectRatio = `${w}/${h}`;
  stage.style.background = c.bg;
  stage.replaceChildren();
  const pct = (v, total) => (v / total) * 100 + "%";
  c.slots.forEach((s, i) => {
    const grip = el("i");
    const box = el("div", { className: "slot" }, String(i + 1), grip);
    const place = () => Object.assign(box.style, { left: pct(s.x, w), top: pct(s.y, h), width: pct(s.w, w), height: pct(s.h, h) });
    place();
    drag(box, (dx, dy, start) => { s.x = clamp(start.x + dx, 0, w - s.w); s.y = clamp(start.y + dy, 0, h - 110 - s.h); place(); }, () => ({ ...s }));
    drag(grip, (dx, dy, start) => { s.w = clamp(start.w + dx, 50, w - s.x); s.h = clamp(start.h + dy, 50, h - 110 - s.y); place(); }, () => ({ ...s }));
    stage.append(box);
  });
  if (tpl.frame) {
    const frame = el("img", { alt: "" });
    stage.append(frame);
    setImage(frame, `admin/templates/${tpl.id}/frame.png?v=${tpl.frame}`);
  }
  if (c.show_title) {
    const title = el("div", { className: "title" }, "ชื่องาน");
    const place = () => (title.style.top = pct(c.title.y, h));
    title.style.color = c.color;
    place();
    drag(title, (dx, dy, start) => { c.title.y = clamp(start.y + dy, 0, h - 110); place(); }, () => ({ ...c.title }));
    stage.append(title);
  }
  stage.append(el("div", { className: "codezone", style: `height:${pct(110, h)};color:${c.color}` }, "RSBS-00000"));
}
const clamp = (v, lo, hi) => Math.round(Math.max(lo, Math.min(hi, v)));
function drag(node, move, snapshot) {
  node.onpointerdown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const scale = SIZE[tpl.layout][0] / $("stage").clientWidth;
    const start = snapshot(), x0 = e.clientX, y0 = e.clientY;
    node.setPointerCapture(e.pointerId);
    node.onpointermove = (m) => move((m.clientX - x0) * scale, (m.clientY - y0) * scale, start);
    node.onpointerup = node.onpointercancel = () => (node.onpointermove = null);
  };
}
for (const [id, apply] of [["tplBg", (v) => (tpl.config.bg = v)], ["tplColor", (v) => (tpl.config.color = v)], ["tplSize", (v) => (tpl.config.title.size = Number(v))]])
  $(id).oninput = () => { apply($(id).value); drawStage(); };
$("tplShowTitle").onchange = () => { tpl.config.show_title = $("tplShowTitle").checked; drawStage(); };
$("tplSelect").onchange = () => pickTemplate();
async function saveTemplate(asNew) {
  const r = await api("admin/templates", { id: asNew ? null : tpl.id, layout: tpl.layout, name: $("tplName").value + (asNew ? " (สำเนา)" : ""), config: tpl.config });
  await loadTemplates();
  $("tplSelect").value = r.id;
  pickTemplate();
}
$("tplSave").onclick = guard(() => saveTemplate(false));
$("tplCopy").onclick = guard(() => saveTemplate(true));
$("tplFrame").onchange = guard(async () => {
  const form = new FormData();
  form.append("file", $("tplFrame").files[0]);
  $("tplFrame").value = "";
  await saveTemplate(false);
  await api(`admin/templates/${tpl.id}/frame`, form);
  await loadTemplates();
  pickTemplate();
});
$("tplNoFrame").onclick = guard(async () => {
  await api(`admin/templates/${tpl.id}/frame`, undefined, "DELETE");
  await loadTemplates();
  pickTemplate();
});

// ---------- ตั้งค่า (เฉพาะคอมหน้างาน) ----------
async function loadSettings() {
  const { values, printers } = await api("admin/settings");
  fill($("set_printer"), printers.map((p) => [p, p]), values.printer);
  for (const [key, value] of Object.entries(values)) {
    const input = $("set_" + key);
    if (input.type === "checkbox") input.checked = value; else input.value = value;
  }
}
$("settingsSave").onclick = guard(async () => {
  const body = {};
  document.querySelectorAll('[id^="set_"]').forEach((i) => (body[i.id.slice(4)] = i.type === "checkbox" ? i.checked : i.value));
  await api("admin/settings", body);
  alert("บันทึกแล้ว");
  await refreshStatus();
});
$("onlineSave").onclick = guard(async () => {
  await api("admin/online-password", { password: $("onlinePass").value });
  $("onlinePass").value = "";
  alert("ตั้งรหัสผ่าน Admin ออนไลน์แล้ว");
});

if (REMOTE) {
  document.querySelectorAll(".local-only").forEach((n) => (n.style.display = "none"));
  showLogin();
} else api("me").then((r) => (r.mustChange ? screen("change") : enter())).catch(showLogin);
