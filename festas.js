import { supabase } from "./supabase-client.js";
import { putInspection, deleteInspection, getInspections, putCache, getCache } from "./festas-db.js";
import { gerarPdfFesta } from "./festas-pdf.js";
import { formatDateTime, pad, slugify } from "./format.js";
import { CONDO_NOME } from "./config.js";
import {
  BUCKET, FASES, PROBLEMAS, escapeHtml, money, eventDate, eventLabel, resultText,
  hasProblem, photoUrls, photoData, blobToDataUrl, uploadPdf, pdfExists, qrHtml
} from "./festas-common.js";

const MAX_PHOTOS = 3; // por item
const OPEN_KEY = "festasCB_aberta"; // checklist aberto, para retomar se a página recarregar

const root = document.getElementById("screen-festas");
const cameraInput = document.getElementById("festasCameraInput");

let ctx = null;        // { profile, processPhoto, showToast, setLoading }
let spaces = [];       // [{ id, name, terms, checklist_items }]
let openParties = [];  // festas entregues que esperam a devolução: { ...festa, entrada }
let records = [];      // checklists deste funcionário que ainda estão no aparelho
let current = null;    // checklist sendo preenchido
let view = "list";     // list | setup | items | sign | summary
let urls = {};         // fotos dos itens: caminho -> endereço
let summary = null;    // { id, phase, title, text, blob, fileName }
let photoItem = null;  // item esperando a foto da câmera
let stale = false;     // a lista mostrada é a cópia do aparelho (sem internet)?
let inks = {};         // assinaturas sendo feitas: signature (morador) e employee_signature

/* ---------------------------------------------------------
   ENTRADA / SAÍDA
--------------------------------------------------------- */
export async function startFestas(context) {
  ctx = context;
  summary = null;
  records = (await getInspections()).filter((r) => r.employee_id === ctx.profile.id);
  spaces = (await getCache("spaces")) || [];
  openParties = (await getCache("parties")) || [];
  current = records.find((r) => r.id === localStorage.getItem(OPEN_KEY) && !r.finished_at) || null;
  view = current ? "items" : "list";
  render();
  refreshFestas();
  sync();
}

export function stopFestas() {
  ctx = null; current = null; records = []; summary = null; view = "list";
  localStorage.removeItem(OPEN_KEY);
  root.innerHTML = "";
}

export function festasPendingCount() {
  return ctx ? records.length : 0;
}

// Traz do servidor os espaços e as festas em aberto. Sem internet, fica
// valendo a última cópia guardada no aparelho.
export async function refreshFestas() {
  const session = ctx;
  if (!session) return;
  const [s, p] = await Promise.all([
    supabase.from("checklist_spaces").select("*, checklist_items(*)").order("name"),
    supabase.from("parties").select("*, party_inspections(*)").is("closed_at", null).order("event_date")
  ]);
  if (ctx !== session) return;
  stale = Boolean(s.error || p.error);
  if (stale) {
    console.error("Usando a cópia local dos espaços de festa:", s.error || p.error);
  } else {
    spaces = s.data.filter((space) => space.checklist_items.length); // sem itens = ainda em cadastro
    for (const space of spaces) space.checklist_items.sort((a, b) => a.sort_order - b.sort_order);
    openParties = p.data
      .map(({ party_inspections, ...party }) => ({ ...party, entrada: party_inspections.find((i) => i.phase === "entrada") }))
      .filter((party) => party.entrada);
    try {
      await putCache("spaces", spaces);
      await putCache("parties", openParties);
    } catch (err) {
      console.error("Falha ao guardar a cópia local:", err);
    }
  }
  if (ctx === session && view === "list") render(true);
}

/* ---------------------------------------------------------
   SALVAR NO APARELHO + ENVIAR AO SERVIDOR
--------------------------------------------------------- */
async function saveLocal(rec) {
  try {
    await putInspection(rec);
    return true;
  } catch (err) {
    console.error("Falha ao salvar o checklist no aparelho:", err);
    if (ctx) ctx.showToast("Não foi possível salvar no aparelho. Verifique o espaço disponível.", 4500);
    return false;
  }
}

const waiting = () => records.filter((r) => r.finished_at && !r.rejected);

let syncing = false;
let syncAgain = false;

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    do {
      syncAgain = false;
      const session = ctx;
      let sent = false;
      // A entrega vai antes: o banco recusa devolução de festa sem entrega.
      const queue = waiting().sort((a, b) => a.phase.localeCompare(b.phase));
      for (const rec of queue) {
        if (!session || ctx !== session) break;
        try {
          await send(rec);
          sent = true;
        } catch (err) {
          console.error("Falha ao enviar o checklist (nova tentativa em breve):", err);
          // 23505: já existe esta etapa. 23503: a festa foi excluída.
          if (err && (err.code === "23505" || err.code === "23503")) {
            rec.rejected = err.code === "23505"
              ? `Outra pessoa já registrou a ${FASES[rec.phase].toLowerCase()} desta festa.`
              : "Esta festa foi excluída pelo administrador.";
            await saveLocal(rec);
          }
        }
      }
      if (session && ctx === session) {
        if (sent) await refreshFestas();
        if (view === "list" || view === "summary") render(true);
        updateSyncStatus();
      }
    } while (syncAgain);
  } finally {
    syncing = false;
  }
}

function check({ error }) {
  if (error) throw error;
}

const allPhotos = (rec) => Object.values(rec.results).flatMap((r) => r.photos || []);
const photoPath = (rec, photo) => `festas/${rec.party.id}/${photo.id}.jpg`;

// Resultados no formato do banco (fotos viram caminhos).
function toRow(rec) {
  const results = {};
  for (const [id, r] of Object.entries(rec.results)) {
    results[id] = r.status === "ok" ? { status: "ok" } : {
      status: "problema", kind: r.kind, affected: r.affected, note: r.note.trim(),
      photo_paths: r.photos.map((p) => photoPath(rec, p))
    };
  }
  return {
    id: rec.id, party_id: rec.party.id, phase: rec.phase,
    employee_id: rec.employee_id, employee_name: rec.employee_name,
    results, notes: rec.notes.trim(),
    signature: rec.absent ? null : rec.signature,
    employee_signature: rec.employee_signature || null, // sem ela só o que foi finalizado antes de o app pedir
    absent_reason: rec.absent ? rec.absent_reason.trim() : null,
    finished_at: rec.finished_at
  };
}

// Cada etapa pode ser repetida sem duplicar nada, caso a resposta se perca.
async function send(rec) {
  const once = { onConflict: "id", ignoreDuplicates: true };
  if (rec.phase === "entrada") check(await supabase.from("parties").upsert(rec.party, once));
  for (const photo of allPhotos(rec)) {
    if (photo.uploaded) continue;
    const blob = await (await fetch(photo.dataUrl)).blob();
    const { error } = await supabase.storage.from(BUCKET).upload(photoPath(rec, photo), blob, { contentType: "image/jpeg" });
    if (error && !/already exists/i.test(error.message)) throw error;
    photo.uploaded = true;
  }
  check(await supabase.from("party_inspections").upsert(toRow(rec), once));
  // Depois da vistoria: o banco só aceita o PDF de uma vistoria já registrada.
  if (rec.pdf) await uploadPdf(rec.id, rec.pdf);
  records = records.filter((r) => r !== rec);
  await deleteInspection(rec.id);
}

window.addEventListener("online", () => { if (ctx) { refreshFestas(); sync(); } });
// Quem faz a devolução costuma ser outra pessoa: ao voltar para o app, busca
// as entregas feitas em outros aparelhos.
document.addEventListener("visibilitychange", () => {
  if (ctx && view === "list" && !document.hidden) refreshFestas();
});
setInterval(() => { if (ctx && navigator.onLine && waiting().length) sync(); }, 60000);

function updateSyncStatus() {
  const el = root.querySelector("[data-sync]");
  if (!el || !ctx) return;
  const pending = waiting().length;
  el.textContent = pending ? "⏳ Salvo no aparelho, aguardando envio" : "✓ Tudo enviado";
  el.classList.toggle("ok", !pending);
}

/* ---------------------------------------------------------
   TELAS
--------------------------------------------------------- */
const screens = { list: listHtml, setup: setupHtml, items: itemsHtml, sign: signHtml, summary: summaryHtml };

function render(keepScroll = false) {
  if (!ctx) return;
  root.innerHTML = screens[view]();
  inks = {};
  if (view === "sign") root.querySelectorAll("[data-ink]").forEach(setupSignature);
  if (view === "items") loadItemPhotos();
  updateSyncStatus();
  if (!keepScroll) window.scrollTo(0, 0);
}

function go(next) {
  view = next;
  if (current && (view === "items" || view === "sign")) localStorage.setItem(OPEN_KEY, current.id);
  else localStorage.removeItem(OPEN_KEY);
  render();
}

// Festas que podem ser devolvidas: as do servidor mais as entregues neste
// aparelho que ainda não foram enviadas.
function returnable() {
  const taken = new Set(records.filter((r) => r.phase === "saida").map((r) => r.party.id));
  const local = records.filter((r) => r.phase === "entrada" && r.finished_at && !r.rejected);
  const localIds = new Set(local.map((r) => r.party.id));
  return [
    ...local.map((r) => ({ ...r.party, entrada: toRow(r) })),
    ...openParties.filter((p) => !localIds.has(p.id))
  ].filter((p) => !taken.has(p.id)).sort((a, b) => a.event_date.localeCompare(b.event_date));
}

function partyLines(p) {
  return `
    <div class="shift-occ-head"><strong>${escapeHtml(p.space_name)}</strong><span>${escapeHtml(eventLabel(p))}</span></div>
    <p>${escapeHtml(p.resident_name)} • ${escapeHtml(p.unit)}</p>`;
}

function listHtml() {
  const drafts = records.filter((r) => !r.finished_at);
  const rejected = records.filter((r) => r.rejected);
  const back = returnable();
  return `
    <div class="card">
      <h1>Checklist do espaço</h1>
      <p class="subtitle">Confira o espaço com o morador antes e depois da festa.</p>
      <button type="button" class="btn btn-primary btn-block" data-action="new">+ Nova entrega (antes da festa)</button>
      <p class="sync-status" data-sync></p>
    </div>
    ${rejected.map((r) => `
      <div class="card shift-occ">
        ${partyLines(r.party)}
        <p class="festa-alerta">${escapeHtml(r.rejected)} O checklist deste aparelho não foi enviado.</p>
        <div class="func-actions"><button type="button" class="btn-danger-sm" data-action="discard" data-id="${r.id}">Descartar</button></div>
      </div>`).join("")}
    ${drafts.length ? `<h2 class="festa-titulo">Em andamento</h2>` : ""}
    ${drafts.map((r) => `
      <div class="card shift-occ">
        ${partyLines(r.party)}
        <p>${FASES[r.phase]}: ${Object.keys(r.results).length} de ${r.party.items.length} itens conferidos</p>
        <div class="func-actions">
          <button type="button" class="btn-secondary-sm" data-action="resume" data-id="${r.id}">Continuar</button>
          <button type="button" class="btn-danger-sm" data-action="discard" data-id="${r.id}">Descartar</button>
        </div>
      </div>`).join("")}
    <div class="festa-cabecalho">
      <h2 class="festa-titulo">Aguardando devolução</h2>
      <button type="button" class="btn-secondary-sm" data-action="refresh">Atualizar lista</button>
    </div>
    ${stale ? `<p class="festa-alerta">Sem internet: entregas feitas por outras pessoas podem não aparecer aqui.</p>` : ""}
    ${back.length ? back.map((p) => `
      <div class="card shift-occ">
        ${partyLines(p)}
        <p>Entregue por ${escapeHtml(p.entrada.employee_name)} em ${formatDateTime(p.entrada.finished_at).slice(0, 16)}</p>
        <div class="func-actions">
          <button type="button" class="btn-secondary-sm" data-action="return" data-id="${p.id}">Fazer devolução (depois da festa)</button>
          <button type="button" class="btn-secondary-sm" data-action="qr" data-id="${p.id}">QR code da entrega</button>
        </div>
        <div data-qr></div>
      </div>`).join("") : `<p class="admin-empty">Nenhuma festa aguardando devolução.</p>`}`;
}

function setupHtml() {
  if (!spaces.length) {
    return `
      <div class="card">
        <h1>Nova entrega</h1>
        <p class="subtitle">Nenhum espaço carregado. Conecte à internet e tente de novo.</p>
        <button type="button" class="btn btn-link btn-block" data-action="list">Voltar</button>
      </div>`;
  }
  const now = new Date();
  return `
    <div class="card">
      <h1>Nova entrega</h1>
      <label for="ftEspaco">Espaço</label>
      <select id="ftEspaco">
        ${spaces.length > 1 ? `<option value="">Selecione...</option>` : ""}
        ${spaces.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}
      </select>
      <label for="ftMorador">Nome do morador responsável</label>
      <input type="text" id="ftMorador" autocomplete="off" placeholder="Nome completo">
      <label for="ftUnidade">Bloco e apartamento</label>
      <input type="text" id="ftUnidade" autocomplete="off" placeholder="ex: Torre Figueira, 52">
      <label for="ftData">Data da festa</label>
      <input type="date" id="ftData" value="${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}">
      <div class="festa-horas">
        <div><label for="ftInicio">Início</label><input type="time" id="ftInicio"></div>
        <div><label for="ftFim">Término (opcional)</label><input type="time" id="ftFim"></div>
      </div>
      <label>O morador vai usar os utensílios (taças, pratos, talheres...)?</label>
      <div class="choice-row">
        <label class="choice"><input type="radio" name="ftUtensilios" value="sim"><span>Sim</span></label>
        <label class="choice"><input type="radio" name="ftUtensilios" value="nao"><span>Não</span></label>
      </div>
      <button type="button" class="btn btn-primary btn-block" data-action="start">Começar a conferência</button>
      <button type="button" class="btn btn-link btn-block" data-action="list">Cancelar</button>
    </div>`;
}

function itemsHtml() {
  const { party, phase } = current;
  return `
    <div class="card">
      <h1>${FASES[phase]} • ${escapeHtml(party.space_name)}</h1>
      <p class="subtitle">${escapeHtml(party.resident_name)} • ${escapeHtml(party.unit)}<br>${escapeHtml(eventLabel(party))}</p>
      <button type="button" class="btn btn-link btn-block" data-action="list">Voltar para a lista (fica salvo)</button>
    </div>
    <div class="progress-wrap">
      <div class="progress-bar"><div class="progress-fill" data-progress></div></div>
      <span class="progress-label" data-progress-label></span>
    </div>
    ${party.items.map((item) => `<div class="card festa-item" data-item="${item.id}">${itemHtml(item)}</div>`).join("")}
    <button type="button" class="btn btn-primary btn-block" data-action="to-sign">Continuar para a assinatura</button>`;
}

function itemHtml(item) {
  const r = current.results[item.id];
  const before = current.entrada && current.entrada.results[item.id];
  const problem = hasProblem(r);
  return `
    <div class="festa-item-topo">
      <img data-foto="${escapeHtml(item.photo_path || "")}" src="${escapeHtml(urls[item.photo_path] || "assets/icon-192.png")}" alt="">
      <div>
        <strong>${escapeHtml(item.name)}</strong>
        <span>Quantidade: <b>${item.quantity}</b></span>
        <span>${money(item.unit_value)}${item.quantity > 1 ? " cada" : ""}</span>
      </div>
    </div>
    ${before ? `<p class="festa-antes ${hasProblem(before) ? "ruim" : ""}">Na entrega: ${escapeHtml(resultText(before))}${before.note ? ` (${escapeHtml(before.note)})` : ""}</p>` : ""}
    <div class="choice-row">
      <button type="button" class="festa-op ${r && !problem ? "ok" : ""}" data-action="ok" aria-pressed="${Boolean(r) && !problem}">✓ OK</button>
      <button type="button" class="festa-op ${problem ? "ruim" : ""}" data-action="problem" aria-pressed="${problem}">Falta ou problema</button>
    </div>
    ${problem ? `
      <div class="festa-problema">
        <label>O que aconteceu</label>
        <div class="choice-row">${Object.entries(PROBLEMAS).map(([key, label]) => `
          <label class="choice"><input type="radio" name="kind-${item.id}" data-field="kind" value="${key}" ${r.kind === key ? "checked" : ""}><span>${label}</span></label>`).join("")}</div>
        <label for="qt-${item.id}">Quantos, de ${item.quantity}</label>
        <input type="number" id="qt-${item.id}" data-field="affected" inputmode="numeric" min="1" max="${item.quantity}" value="${r.affected || ""}">
        <label for="ob-${item.id}">Observação</label>
        <textarea id="ob-${item.id}" data-field="note" rows="2" placeholder="ex: perna riscada, mancha no assento">${escapeHtml(r.note)}</textarea>
        ${r.photos.length ? `<div class="photo-grid">${r.photos.map((p) => `
          <div><img src="${p.thumb}" alt="Foto do problema"><button type="button" class="occ-remove" data-action="photo-remove" data-photo="${p.id}">Remover</button></div>`).join("")}</div>` : ""}
        ${r.photos.length < MAX_PHOTOS ? `<button type="button" class="btn-occ btn-add" data-action="photo">📷 Tirar foto</button>` : ""}
      </div>` : ""}`;
}

function signHtml() {
  const { party, phase } = current;
  const problems = party.items.filter((i) => hasProblem(current.results[i.id]));
  return `
    <div class="card">
      <h1>${FASES[phase]}: assinatura</h1>
      <p class="subtitle">${escapeHtml(party.space_name)} • ${escapeHtml(party.resident_name)} • ${escapeHtml(party.unit)}</p>
      <p><strong>${party.items.length - problems.length} de ${party.items.length} itens OK.</strong></p>
      ${problems.length ? `<ul class="festa-lista">${problems.map((i) => {
        const r = current.results[i.id];
        return `<li><b>${escapeHtml(i.name)}</b>: ${escapeHtml(resultText(r))}${r.note ? ` (${escapeHtml(r.note)})` : ""}</li>`;
      }).join("")}</ul>` : ""}
      <label for="ftObs">Observações (opcional)</label>
      <textarea id="ftObs" data-rec="notes" rows="3">${escapeHtml(current.notes)}</textarea>
      ${party.terms ? `<label>Termo de responsabilidade</label><div class="festa-termo">${escapeHtml(party.terms)}</div>` : ""}
      ${phase === "saida" ? `
        <label class="festa-check"><input type="checkbox" data-absent ${current.absent ? "checked" : ""}> O morador não está presente para assinar</label>
        <div data-absent-box ${current.absent ? "" : "hidden"}>
          <label for="ftAusente">Motivo</label>
          <input type="text" id="ftAusente" data-rec="absent_reason" placeholder="ex: deixou a chave na portaria" value="${escapeHtml(current.absent_reason)}">
        </div>` : ""}
      <div data-sign-box ${current.absent ? "hidden" : ""}>
        ${inkHtml("signature", `Assinatura do morador: ${party.resident_name}`)}
      </div>
      ${inkHtml("employee_signature", `Assinatura do funcionário: ${current.employee_name}`)}
      <button type="button" class="btn btn-primary btn-block" data-action="finish">Finalizar e gerar PDF</button>
      <button type="button" class="btn btn-link btn-block" data-action="to-items">Voltar aos itens</button>
    </div>`;
}

function inkHtml(field, label) {
  return `
    <label>${escapeHtml(label)}</label>
    <canvas class="festa-assinatura" data-ink="${field}" width="900" height="360" aria-label="Área para assinar com o dedo"></canvas>
    <button type="button" class="occ-remove" data-action="clear-sign" data-field-ink="${field}">Limpar assinatura</button>`;
}

// O link só abre depois que o PDF chega ao servidor.
function summaryQrHtml() {
  const rec = records.find((r) => r.id === summary.id);
  if (!rec) return qrHtml(summary.id, summary.phase);
  if (rec.rejected) return `<p class="festa-alerta">${escapeHtml(rec.rejected)} Este checklist não foi enviado.</p>`;
  return `<p class="subtitle">O QR code para o morador aparece aqui assim que o checklist for enviado.</p>`;
}

function summaryHtml() {
  return `
    <div class="card center">
      <div class="success-icon">✓</div>
      <h2>${escapeHtml(summary.title)}</h2>
      <p>${escapeHtml(summary.text)}</p>
      ${summaryQrHtml()}
      <button type="button" class="btn btn-primary btn-block" data-action="share">Compartilhar checklist (PDF)</button>
      <button type="button" class="btn btn-secondary btn-block" data-action="download">Baixar PDF</button>
      <button type="button" class="btn btn-link btn-block" data-action="list">Voltar para a lista</button>
      <p class="sync-status" data-sync></p>
    </div>`;
}

function updateProgress() {
  const bar = root.querySelector("[data-progress]");
  if (!bar) return;
  const total = current.party.items.length;
  const done = Object.keys(current.results).length;
  bar.style.width = `${(done / total) * 100}%`;
  root.querySelector("[data-progress-label]").textContent = `${done}/${total} conferidos`;
}

async function loadItemPhotos() {
  updateProgress();
  const paths = current.party.items.map((i) => i.photo_path);
  if (paths.every((p) => !p || urls[p])) return;
  Object.assign(urls, await photoUrls(paths));
  root.querySelectorAll("[data-foto]").forEach((img) => {
    if (urls[img.dataset.foto]) img.src = urls[img.dataset.foto];
  });
}

/* ---------------------------------------------------------
   ASSINATURA (dedo, caneta ou mouse)
--------------------------------------------------------- */
function setupSignature(canvas) {
  const g = canvas.getContext("2d");
  g.lineWidth = 5; g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = "#0b2545";
  const ink = { canvas, g, length: 0 };
  inks[canvas.dataset.ink] = ink;
  const point = (e) => {
    const box = canvas.getBoundingClientRect();
    return [(e.clientX - box.left) * canvas.width / box.width, (e.clientY - box.top) * canvas.height / box.height];
  };
  let last = null;
  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    last = point(e);
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* sem captura, o traço só para na borda */ }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!last) return;
    const next = point(e);
    g.beginPath(); g.moveTo(...last); g.lineTo(...next); g.stroke();
    ink.length += Math.hypot(next[0] - last[0], next[1] - last[1]);
    last = next;
  });
  for (const type of ["pointerup", "pointercancel"]) canvas.addEventListener(type, () => { last = null; });
}

/* ---------------------------------------------------------
   AÇÕES
--------------------------------------------------------- */
const value = (id) => document.getElementById(id).value.trim();
const itemOf = (el) => {
  const id = el.closest("[data-item]").dataset.item;
  return current.party.items.find((i) => i.id === id);
};

function redrawItem(item) {
  root.querySelector(`[data-item="${item.id}"]`).innerHTML = itemHtml(item);
  updateProgress();
}

function newRecord(phase, party, entrada) {
  return {
    id: crypto.randomUUID(), employee_id: ctx.profile.id, employee_name: ctx.profile.full_name,
    phase, party, entrada, entradaPhotos: {}, results: {}, notes: "",
    absent: false, absent_reason: "", signature: null, employee_signature: null, finished_at: null
  };
}

async function open(rec) {
  current = rec;
  records.push(rec);
  await saveLocal(rec);
  go("items");
}

function itemProblem(item) {
  const r = current.results[item.id];
  if (!r) return "Falta conferir este item";
  if (r.status === "ok") return null;
  if (!r.kind) return "Informe o que aconteceu";
  if (!Number.isInteger(r.affected) || r.affected < 1 || r.affected > item.quantity) return `Informe quantos, de 1 a ${item.quantity}`;
  if (r.kind !== "falta" && !r.note.trim()) return "Descreva o problema na observação";
  return null;
}

const actions = {
  list() {
    current = null; summary = null;
    go("list");
    refreshFestas();
  },
  async refresh(btn) {
    btn.disabled = true;
    await refreshFestas();
    if (ctx) ctx.showToast(stale ? "Sem internet: não foi possível atualizar." : "Lista atualizada.");
  },
  new() { go("setup"); },

  async start() {
    const space = spaces.find((s) => s.id === document.getElementById("ftEspaco").value);
    const utensils = root.querySelector('[name="ftUtensilios"]:checked');
    const problem =
      !space ? "Selecione o espaço." :
      !value("ftMorador") ? "Informe o nome do morador." :
      !value("ftUnidade") ? "Informe o bloco e o apartamento." :
      !value("ftData") ? "Informe a data da festa." :
      !value("ftInicio") ? "Informe o horário de início." :
      !utensils ? "Informe se o morador vai usar os utensílios." : null;
    if (problem) { ctx.showToast(problem); return; }
    const uses = utensils.value === "sim";
    const items = space.checklist_items.filter((i) => uses || !i.is_utensil)
      .map(({ id, name, quantity, unit_value, photo_path }) => ({ id, name, quantity, unit_value: Number(unit_value), photo_path }));
    await open(newRecord("entrada", {
      id: crypto.randomUUID(), space_id: space.id, space_name: space.name, terms: space.terms,
      items, uses_utensils: uses,
      resident_name: value("ftMorador"), unit: value("ftUnidade"),
      event_date: value("ftData"), start_time: value("ftInicio"), end_time: value("ftFim") || null
    }, null));
  },

  async return(btn) {
    const { entrada, ...party } = returnable().find((p) => p.id === btn.dataset.id);
    const rec = newRecord("saida", party, entrada);
    // As fotos da entrega vão junto, para o PDF sair completo sem internet.
    const local = records.find((r) => r.phase === "entrada" && r.party.id === party.id);
    if (local) for (const p of allPhotos(local)) rec.entradaPhotos[photoPath(local, p)] = p.dataUrl;
    await open(rec);
    if (!local) await fetchEntradaPhotos(rec);
  },

  async qr(btn) {
    const { entrada } = returnable().find((p) => p.id === btn.dataset.id);
    const box = btn.closest(".card").querySelector("[data-qr]");
    if (box.innerHTML) { box.innerHTML = ""; return; }
    btn.disabled = true;
    const exists = await pdfExists(entrada.id);
    btn.disabled = false;
    if (exists) box.innerHTML = qrHtml(entrada.id, "entrada");
    else if (ctx) ctx.showToast(exists === null ? "Sem internet: não foi possível abrir o QR code." : "A cópia desta entrega ainda não foi enviada. Peça ao administrador para gerar pelo painel.", 4500);
  },
  resume(btn) {
    current = records.find((r) => r.id === btn.dataset.id);
    go("items");
  },
  async discard(btn) {
    const rec = records.find((r) => r.id === btn.dataset.id);
    if (!confirm("Descartar este checklist? O que foi preenchido neste aparelho será apagado.")) return;
    records = records.filter((r) => r !== rec);
    await deleteInspection(rec.id);
    render(true);
    refreshFestas();
  },

  ok(btn) {
    const item = itemOf(btn);
    const r = current.results[item.id];
    if (hasProblem(r) && (r.note.trim() || r.photos.length) && !confirm("Marcar como OK e apagar o problema escrito aqui?")) return;
    current.results[item.id] = { status: "ok" };
    redrawItem(item);
    saveLocal(current);
  },
  problem(btn) {
    const item = itemOf(btn);
    if (hasProblem(current.results[item.id])) return;
    current.results[item.id] = { status: "problema", kind: "", affected: item.quantity === 1 ? 1 : null, note: "", photos: [] };
    redrawItem(item);
    saveLocal(current);
  },

  photo(btn) {
    photoItem = itemOf(btn);
    cameraInput.value = "";
    // Grava antes de abrir a câmera: o Android pode fechar a página. Sem
    // await, para o navegador aceitar a abertura como resultado do toque.
    saveLocal(current);
    cameraInput.click();
  },
  "photo-remove"(btn) {
    const item = itemOf(btn);
    const r = current.results[item.id];
    r.photos = r.photos.filter((p) => p.id !== btn.dataset.photo);
    redrawItem(item);
    saveLocal(current);
  },

  "to-sign"() {
    const bad = current.party.items.find(itemProblem);
    if (bad) {
      ctx.showToast(`${bad.name}: ${itemProblem(bad).toLowerCase()}.`, 4000);
      root.querySelector(`[data-item="${bad.id}"]`).scrollIntoView({ block: "center" });
      return;
    }
    go("sign");
  },
  "to-items"() { go("items"); },
  "clear-sign"(btn) {
    const ink = inks[btn.dataset.fieldInk];
    ink.g.clearRect(0, 0, ink.canvas.width, ink.canvas.height);
    ink.length = 0;
  },

  async finish() {
    const rec = current;
    const { showToast, setLoading } = ctx;
    if (rec.absent && !rec.absent_reason.trim()) { showToast("Informe por que o morador não está presente."); return; }
    if (!rec.absent && inks.signature.length < 150) { showToast("Falta a assinatura do morador."); return; }
    if (inks.employee_signature.length < 150) { showToast("Falta a assinatura do funcionário."); return; }
    if (!confirm(`Finalizar a ${FASES[rec.phase].toLowerCase()}? Depois disso não será possível alterar.`)) return;
    rec.signature = rec.absent ? null : inks.signature.canvas.toDataURL("image/png");
    rec.employee_signature = inks.employee_signature.canvas.toDataURL("image/png");
    const finishedAt = new Date().toISOString();
    setLoading(true, "Gerando PDF...");
    try {
      if (rec.phase === "saida") await fetchEntradaPhotos(rec);
      const row = { ...toRow(rec), finished_at: finishedAt };
      const local = { ...rec.entradaPhotos };
      for (const p of allPhotos(rec)) local[photoPath(rec, p)] = p.dataUrl;
      const blob = await gerarPdfFesta({
        party: rec.party,
        entrada: rec.phase === "entrada" ? row : rec.entrada,
        saida: rec.phase === "saida" ? row : null,
        getPhoto: async (path) => local[path] || photoData(path)
      });
      rec.finished_at = finishedAt;
      rec.pdf = blob;
      if (!(await saveLocal(rec))) { rec.finished_at = null; rec.pdf = null; return; }
      const problems = Object.values(rec.results).filter(hasProblem).length;
      summary = {
        id: rec.id,
        phase: rec.phase,
        blob,
        title: `${FASES[rec.phase]} registrada!`,
        text: `${rec.party.space_name}, ${rec.party.resident_name}, festa de ${eventDate(rec.party.event_date)}: ` +
          (problems ? `${problems} ${problems > 1 ? "itens" : "item"} com falta ou problema.` : "todos os itens OK."),
        fileName: `Checklist_${slugify(rec.party.space_name)}_${rec.party.event_date}_${slugify(FASES[rec.phase])}.pdf`
      };
      current = null;
      go("summary");
      sync();
    } catch (err) {
      console.error(err);
      showToast("Erro ao gerar o PDF. O checklist continua salvo, tente novamente.", 4500);
    } finally {
      setLoading(false);
    }
  },

  async share() {
    const file = new File([summary.blob], summary.fileName, { type: "application/pdf" });
    if (!navigator.canShare || !navigator.canShare({ files: [file] })) {
      ctx.showToast('Compartilhamento direto não disponível. Use "Baixar PDF".');
      return;
    }
    try {
      await navigator.share({ files: [file], title: "Checklist do espaço", text: `Checklist - ${CONDO_NOME}` });
    } catch (err) {
      if (err && err.name !== "AbortError") ctx.showToast("Não foi possível compartilhar o checklist.");
    }
  },
  download() {
    const url = URL.createObjectURL(summary.blob);
    const a = document.createElement("a");
    a.href = url; a.download = summary.fileName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
};

async function fetchEntradaPhotos(rec) {
  const paths = Object.values(rec.entrada.results).flatMap((r) => r.photo_paths || []).filter((p) => !rec.entradaPhotos[p]);
  if (!paths.length) return;
  await Promise.all(paths.map(async (path) => {
    const { data, error } = await supabase.storage.from(BUCKET).download(path);
    if (error) console.error("Foto da entrega indisponível agora:", path, error);
    else rec.entradaPhotos[path] = await blobToDataUrl(data);
  }));
  if (records.includes(rec)) await saveLocal(rec);
}

root.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (btn && ctx) actions[btn.dataset.action](btn);
});

/* ---------------------------------------------------------
   DIGITAÇÃO E FOTOS
--------------------------------------------------------- */
let saveTimer = null;

root.addEventListener("input", (e) => {
  if (!current) return;
  const { field, rec } = e.target.dataset;
  if (field) {
    const r = current.results[itemOf(e.target).id];
    r[field] = field === "affected" ? Number(e.target.value) || null : e.target.value;
  } else if (rec) {
    current[rec] = e.target.value;
  } else if ("absent" in e.target.dataset) {
    current.absent = e.target.checked;
    root.querySelector("[data-absent-box]").hidden = !current.absent;
    root.querySelector("[data-sign-box]").hidden = current.absent;
  } else return;
  clearTimeout(saveTimer);
  const target = current;
  saveTimer = setTimeout(() => { if (records.includes(target)) saveLocal(target); }, 500);
});

cameraInput.addEventListener("change", async () => {
  const item = photoItem;
  const rec = current;
  const r = rec && item && rec.results[item.id];
  if (!hasProblem(r) || !cameraInput.files.length) return;
  const { setLoading, showToast, processPhoto } = ctx;
  setLoading(true, "Processando foto...");
  try {
    const { dataUrl, thumb } = await processPhoto(cameraInput.files[0], new Date(), `${rec.party.space_name} - ${item.name}`);
    r.photos.push({ id: crypto.randomUUID(), dataUrl, thumb, uploaded: false });
    await saveLocal(rec);
    if (current === rec && view === "items") redrawItem(item);
  } catch (err) {
    console.error(err);
    showToast("Não foi possível processar a foto. Tente novamente.");
  } finally {
    setLoading(false);
  }
});
