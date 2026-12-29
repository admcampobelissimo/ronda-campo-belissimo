import { supabase } from "./supabase-client.js";
import { putReport, deleteReport, getReports } from "./portaria-db.js";
import { gerarPdfPortaria } from "./portaria-pdf.js";
import { formatDate, formatTime, pad } from "./format.js";
import { CONDO_NOME } from "./config.js";
import { TURNOS, SITUACOES, TIPOS, VINCULOS, escapeHtml, countLabel, occurrenceBodyHtml } from "./portaria-common.js";

const MAX_PHOTOS = 4;
const BUCKET = "ronda-photos";

const root = document.getElementById("screen-portaria");
const cameraInput = document.getElementById("portariaCameraInput");
const galleryInput = document.getElementById("portariaGalleryInput");

// Dados da sessão: { profile, team, places, processPhoto, showToast, setLoading }.
// Null quando ninguém da portaria está logado.
let ctx = null;
let reports = [];     // turnos deste porteiro que ainda estão no aparelho
let current = null;   // turno aberto. current.draft = ocorrência sendo escrita
let editingShift = false; // corrigindo os dados do turno já aberto
let summary = null;   // { text, blob, fileName } do último turno encerrado

/* ---------------------------------------------------------
   ENTRADA / SAÍDA
--------------------------------------------------------- */
export async function startPortaria(context) {
  ctx = context;
  summary = null;
  editingShift = false;
  reports = (await getReports()).filter((r) => r.employee_id === ctx.profile.id);
  current = reports.find((r) => !r.finished_at) || null;

  // Turno já encerrado ou excluído no servidor não pode continuar editável
  // aqui. Exceção: se sumiu do servidor mas ainda há algo só neste aparelho,
  // o turno é reenviado por inteiro em vez de perder o que foi escrito.
  if (current && current.created) {
    const { data, error } = await supabase.from("shift_reports").select("finished_at").eq("id", current.id).maybeSingle();
    if (!error && !data && (current.draft || !current.occurrences.every(isSynced))) {
      current.created = false;
      current.deleted = [];
      for (const o of current.occurrences) {
        o.syncedRev = 0;
        for (const p of o.photos) p.uploaded = false;
      }
      await saveLocal(current);
    } else if (!error && (!data || data.finished_at)) {
      await deleteReport(current.id);
      reports = reports.filter((r) => r !== current);
      current = null;
    }
  }
  if (current && current.draft) mergeOldFields(current.draft);
  render();
  sync();
}

// Providência e "quem foi avisado" já foram campos separados: em registros
// daquela época, passam para o texto único ao serem editados.
function mergeOldFields(d) {
  if (d.action_taken) d.description += `\n\nProvidência: ${d.action_taken}`;
  if (d.notified) d.description += `\n\nAvisado: ${d.notified}`;
  d.action_taken = "";
  d.notified = "";
  return d;
}

export function stopPortaria() {
  ctx = null; current = null; reports = []; summary = null;
  root.innerHTML = "";
}

export function portariaPendingCount() {
  return ctx ? pendingCount() : 0;
}

/* ---------------------------------------------------------
   SALVAR NO APARELHO + ENVIAR AO SERVIDOR
--------------------------------------------------------- */
async function saveLocal(report) {
  try {
    await putReport(report);
    return true;
  } catch (err) {
    console.error("Falha ao salvar o turno no aparelho:", err);
    if (ctx) ctx.showToast("Não foi possível salvar no aparelho. Verifique o espaço disponível.", 4500);
    return false;
  }
}

const isSynced = (o) => o.syncedRev === o.rev;

function pendingCount() {
  return reports.reduce((n, r) =>
    n + r.occurrences.filter((o) => !isSynced(o)).length + r.deleted.length + (r.created ? 0 : 1) + (r.finished_at ? 1 : 0), 0);
}

function check({ error }) {
  if (error) throw error;
}

let syncing = false;
let syncAgain = false;

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    do {
      syncAgain = false;
      const session = ctx;
      for (const report of [...reports]) {
        if (!session || ctx !== session) break;
        try {
          await syncReport(report);
        } catch (err) {
          console.error("Falha ao enviar o turno (nova tentativa em breve):", err);
        }
      }
      updateSyncStatus();
    } while (syncAgain);
  } finally {
    syncing = false;
  }
}

// O encerramento só é enviado depois de todas as ocorrências: a partir dele
// o banco recusa qualquer alteração do porteiro.
async function syncReport(r) {
  if (!r.created) {
    const team = r.shift_team;
    check(await supabase.from("shift_reports").upsert(
      { id: r.id, team_id: r.team_id, employee_id: r.employee_id, shift: r.shift, shift_team: team, started_at: r.started_at },
      { onConflict: "id" }
    ));
    // Se os dados do turno foram corrigidos durante o envio, vai de novo.
    if (r.shift_team !== team) { syncAgain = true; return; }
    r.created = true;
    await saveLocal(r);
  }

  for (const o of [...r.occurrences]) {
    if (isSynced(o)) continue;
    const rev = o.rev;
    for (const photo of o.photos) {
      if (photo.uploaded) continue;
      const blob = await (await fetch(photo.dataUrl)).blob();
      check(await supabase.storage.from(BUCKET).upload(photoPath(r, photo), blob, { contentType: "image/jpeg", upsert: true }));
      photo.uploaded = true;
    }
    check(await supabase.from("shift_occurrences").upsert({
      id: o.id, report_id: r.id, occurred_at: o.occurred_at, location: o.location,
      category: o.category, description: o.description, people: o.people,
      severity: o.severity || "baixa", // obrigatório no banco, mas não é mais pedido nem mostrado
      action_taken: o.action_taken || null, notified: o.notified || null, status: o.status,
      photo_paths: o.photos.map((p) => photoPath(r, p))
    }, { onConflict: "id" }));
    o.syncedRev = rev;
    await saveLocal(r);
  }

  for (const d of [...r.deleted]) {
    if (d.occurrenceId) check(await supabase.from("shift_occurrences").delete().eq("id", d.occurrenceId));
    if (d.paths.length) check(await supabase.storage.from(BUCKET).remove(d.paths));
    r.deleted = r.deleted.filter((x) => x !== d);
    await saveLocal(r);
  }

  if (r.finished_at && r.deleted.length === 0 && r.occurrences.every(isSynced)) {
    check(await supabase.from("shift_reports").update({ finished_at: r.finished_at }).eq("id", r.id));
    reports = reports.filter((x) => x !== r);
    await deleteReport(r.id);
  }
}

// O nome "occ-" é o que a regra do Storage exige para o porteiro poder
// apagar a própria foto.
function photoPath(r, photo) {
  return `${r.team_id}/${r.employee_id}/${r.id}/occ-${photo.id}.jpg`;
}

window.addEventListener("online", () => { if (ctx) sync(); });
setInterval(() => { if (ctx && navigator.onLine && pendingCount()) sync(); }, 60000);

function updateSyncStatus() {
  const el = root.querySelector("[data-sync]");
  if (!el || !ctx) return;
  const pending = pendingCount();
  el.textContent = pending ? "⏳ Salvo no aparelho, aguardando envio" : "✓ Tudo enviado";
  el.classList.toggle("ok", !pending);
}

/* ---------------------------------------------------------
   TELAS
--------------------------------------------------------- */
function render(keepScroll = false) {
  if (summary) root.innerHTML = summaryHtml();
  else if (!current || editingShift) root.innerHTML = setupHtml();
  else if (current.draft) root.innerHTML = formHtml(current.draft);
  else root.innerHTML = shiftHtml();
  updateSyncStatus();
  if (!keepScroll) window.scrollTo(0, 0);
}

function options(list, selected) {
  return list.map(([value, label]) => `<option value="${escapeHtml(value)}" ${value === selected ? "selected" : ""}>${escapeHtml(label)}</option>`).join("");
}

function memberRowHtml(name) {
  return `
    <div class="turno-pessoa">
      <input type="text" data-member aria-label="Nome de quem está no turno" placeholder="Nome completo" value="${escapeHtml(name)}">
      <button type="button" class="occ-remove" data-action="member-remove">Remover</button>
    </div>`;
}

// Abertura do turno, ou correção dos dados do turno já aberto.
function setupHtml() {
  const names = current && current.shift_team && current.shift_team.length ? current.shift_team : [ctx.profile.full_name];
  return `
    <div class="card">
      <h1>Livro de Ocorrências</h1>
      <p class="subtitle">${escapeHtml(ctx.profile.full_name)} • ${escapeHtml(ctx.team.name)}</p>
      <label for="ptTurno">Turno</label>
      <select id="ptTurno">${options([["", "Selecione..."], ...Object.entries(TURNOS)], current ? current.shift : "")}</select>
      <label>Quem está no turno</label>
      <div id="ptPessoas">${names.map(memberRowHtml).join("")}</div>
      <button type="button" class="btn-occ btn-add" data-action="member-add">+ Adicionar pessoa</button>
      ${current
        ? `<button type="button" class="btn btn-primary btn-block" data-action="shift-save">Salvar dados do turno</button>
           <button type="button" class="btn btn-link btn-block" data-action="shift-cancel">Cancelar</button>`
        : `<button type="button" class="btn btn-primary btn-block" data-action="start">Iniciar turno</button>`}
      <p class="sync-status" data-sync></p>
    </div>`;
}

function shiftHtml() {
  const list = [...current.occurrences].sort((a, b) => new Date(b.occurred_at) - new Date(a.occurred_at));
  return `
    <div class="card">
      <h1>Turno ${TURNOS[current.shift]}</h1>
      <p class="shift-team"><strong>No turno:</strong> ${escapeHtml((current.shift_team || []).join(", ") || "não informado")}
        <button type="button" class="occ-remove" data-action="shift-edit">Corrigir</button></p>
      <p class="subtitle">Livro aberto em ${formatDate(current.started_at)} às ${formatTime(current.started_at)} • ${countLabel(list.length)}</p>
      <button type="button" class="btn btn-primary btn-block" data-action="new">+ Registrar ocorrência</button>
      <button type="button" class="btn btn-secondary btn-block" data-action="finish">Encerrar turno e gerar PDF</button>
      <p class="sync-status" data-sync></p>
    </div>
    ${list.map((o) => `
      <div class="card shift-occ">
        <div class="shift-occ-head"><strong>${escapeHtml(o.category)}</strong><span>${formatDate(o.occurred_at)} ${formatTime(o.occurred_at)}</span></div>
        ${occurrenceBodyHtml(o)}
        ${o.photos.length ? `<div class="photo-grid">${o.photos.map((p) => `<img src="${p.thumb}" alt="Foto da ocorrência">`).join("")}</div>` : ""}
        <div class="func-actions">
          <button type="button" class="btn-secondary-sm" data-action="edit" data-id="${o.id}">Editar</button>
          <button type="button" class="btn-danger-sm" data-action="remove" data-id="${o.id}">Excluir</button>
        </div>
      </div>`).join("")}`;
}

function choiceHtml(field, entries, value) {
  return `<div class="choice-row">${Object.entries(entries).map(([key, label]) => `
    <label class="choice"><input type="radio" name="${field}" data-field="${field}" value="${key}" ${key === value ? "checked" : ""}><span>${label}</span></label>`).join("")}</div>`;
}

function formHtml(d) {
  return `
    <div class="card">
      <h1>${d.isEdit ? "Editar ocorrência" : "Nova ocorrência"}</h1>

      <label for="ptQuando">Data e hora</label>
      <input type="datetime-local" id="ptQuando" data-field="when" value="${escapeHtml(d.when)}">

      <label for="ptTipo">Tipo</label>
      <select id="ptTipo" data-field="category">${options([["", "Selecione..."], ...TIPOS.map((t) => [t, t])], d.category)}</select>


      <label for="ptLocal">Local</label>
      <input type="text" id="ptLocal" data-field="location" list="ptLocais" autocomplete="off" placeholder="ex: Portaria principal, Torre Figueira 5º andar" value="${escapeHtml(d.location)}">
      <datalist id="ptLocais">${ctx.places.map((p) => `<option value="${escapeHtml(p)}">`).join("")}</datalist>

      <label for="ptDescricao">O que aconteceu e providência tomada</label>
      <textarea id="ptDescricao" data-field="description" rows="7" placeholder="Descreva os fatos com clareza e o que foi feito">${escapeHtml(d.description)}</textarea>

      <label>Pessoas envolvidas (opcional)</label>
      ${d.people.map((p, i) => `
        <div class="person-row" data-person="${i}">
          <input type="text" data-person-field="name" aria-label="Nome" placeholder="Nome" value="${escapeHtml(p.name)}">
          <select data-person-field="kind" aria-label="Vínculo">${options(VINCULOS.map((v) => [v, v]), p.kind)}</select>
          <input type="text" data-person-field="unit" aria-label="Bloco e apartamento" placeholder="Bloco / apto" value="${escapeHtml(p.unit)}">
          <button type="button" class="occ-remove" data-action="person-remove">Remover</button>
        </div>`).join("")}
      <button type="button" class="btn-occ btn-add" data-action="person-add">+ Adicionar pessoa</button>

      <label>Fotos (opcional, até ${MAX_PHOTOS})</label>
      ${d.photos.length ? `<div class="photo-grid">${d.photos.map((p) => `
        <div><img src="${p.thumb}" alt="Foto da ocorrência"><button type="button" class="occ-remove" data-action="photo-remove" data-id="${p.id}">Remover</button></div>`).join("")}</div>` : ""}
      ${d.photos.length < MAX_PHOTOS ? `<div class="photo-buttons">
        <button type="button" class="btn-occ btn-add" data-action="photo-camera">📷 Tirar foto</button>
        <button type="button" class="btn-occ btn-add" data-action="photo-gallery">🖼️ Galeria</button>
      </div>` : ""}


      <label>Situação</label>
      ${choiceHtml("status", SITUACOES, d.status)}

      <button type="button" class="btn btn-primary btn-block" data-action="save">Salvar ocorrência</button>
      <button type="button" class="btn btn-link btn-block" data-action="cancel">Cancelar</button>
    </div>`;
}

function summaryHtml() {
  return `
    <div class="card center">
      <div class="success-icon">✓</div>
      <h2>Turno encerrado!</h2>
      <p>${escapeHtml(summary.text)}</p>
      <button type="button" class="btn btn-primary btn-block" data-action="share">Compartilhar relatório (PDF)</button>
      <button type="button" class="btn btn-secondary btn-block" data-action="download">Baixar PDF</button>
      <button type="button" class="btn btn-link btn-block" data-action="new-shift">Iniciar novo turno</button>
      <p class="sync-status" data-sync></p>
    </div>`;
}

/* ---------------------------------------------------------
   AÇÕES
--------------------------------------------------------- */
// Lê e valida turno e nomes na tela; null se faltar algo.
function readShiftForm() {
  const shift = document.getElementById("ptTurno").value;
  if (!shift) { ctx.showToast("Selecione o turno."); return null; }
  const shift_team = [...root.querySelectorAll("[data-member]")].map((i) => i.value.trim()).filter(Boolean);
  if (!shift_team.length) { ctx.showToast("Informe o nome de todos que estão no turno."); return null; }
  return { shift, shift_team };
}

const actions = {
  "member-add"() {
    const list = document.getElementById("ptPessoas");
    list.insertAdjacentHTML("beforeend", memberRowHtml(""));
    list.lastElementChild.querySelector("input").focus();
  },
  "member-remove"(btn) {
    btn.closest(".turno-pessoa").remove();
  },
  "shift-edit"() {
    editingShift = true;
    render();
  },
  "shift-cancel"() {
    editingShift = false;
    render();
  },
  async "shift-save"() {
    const form = readShiftForm();
    if (!form) return;
    Object.assign(current, form, { created: false }); // reenvia os dados do turno
    editingShift = false;
    render();
    if (await saveLocal(current)) ctx.showToast("Dados do turno atualizados.");
    sync();
  },

  async start() {
    const form = readShiftForm();
    if (!form) return;
    const report = {
      id: crypto.randomUUID(),
      team_id: ctx.profile.team_id,
      employee_id: ctx.profile.id,
      ...form,
      started_at: new Date().toISOString(),
      finished_at: null,
      occurrences: [],
      deleted: [],    // [{ occurrenceId?, paths }] a apagar no servidor
      draft: null,
      created: false  // dados do turno já estão no servidor?
    };
    current = report;
    reports.push(report);
    render();
    await saveLocal(report);
    sync();
  },

  new() {
    openDraft({
      id: crypto.randomUUID(), isEdit: false, when: toLocalInput(new Date()),
      category: "", location: "", description: "", people: [],
      photos: [], status: ""
    });
  },

  edit(btn) {
    const o = current.occurrences.find((x) => x.id === btn.dataset.id);
    openDraft({ ...mergeOldFields(structuredClone(o)), isEdit: true, when: toLocalInput(new Date(o.occurred_at)) });
  },

  cancel() {
    if (!confirm("Descartar o que foi escrito nesta ocorrência?")) return;
    openDraft(null);
  },

  async save() {
    const { isEdit, when, ...d } = current.draft;
    const problem =
      !when || isNaN(new Date(when)) ? "Informe a data e a hora." :
      new Date(when) > new Date(Date.now() + 60000) ? "A data e a hora não podem estar no futuro." :
      !d.category ? "Selecione o tipo da ocorrência." :
      !d.location.trim() ? "Informe o local." :
      !d.description.trim() ? "Descreva o que aconteceu e a providência tomada." :
      !d.status ? "Informe a situação." :
      d.people.some((p) => !p.name.trim() && p.unit.trim()) ? "Informe o nome da pessoa envolvida." : null;
    if (problem) { ctx.showToast(problem); return; }

    const old = current.occurrences.find((o) => o.id === d.id);
    const occurrence = {
      ...d,
      occurred_at: new Date(when).toISOString(),
      location: d.location.trim(),
      description: d.description.trim(),
      people: d.people.filter((p) => p.name.trim()).map((p) => ({ ...p, name: p.name.trim(), unit: p.unit.trim() })),
      rev: old ? old.rev + 1 : 1,
      syncedRev: old ? old.syncedRev : 0
    };
    const removed = old ? old.photos.filter((p) => !d.photos.some((x) => x.id === p.id)) : [];
    if (removed.length) current.deleted.push({ paths: removed.map((p) => photoPath(current, p)) });
    current.occurrences = [...current.occurrences.filter((o) => o !== old), occurrence];
    current.draft = null;
    render();
    if (await saveLocal(current)) ctx.showToast(isEdit ? "Ocorrência atualizada." : "Ocorrência registrada.");
    sync();
  },

  async remove(btn) {
    const o = current.occurrences.find((x) => x.id === btn.dataset.id);
    if (!o || !confirm("Excluir esta ocorrência?")) return;
    current.occurrences = current.occurrences.filter((x) => x !== o);
    current.deleted.push({ occurrenceId: o.id, paths: o.photos.map((p) => photoPath(current, p)) });
    render();
    await saveLocal(current);
    sync();
  },

  "person-add"() {
    current.draft.people.push({ name: "", kind: VINCULOS[0], unit: "" });
    saveDraftNow();
    render(true);
    const names = root.querySelectorAll('[data-person-field="name"]');
    names[names.length - 1].focus();
  },
  "person-remove"(btn) {
    current.draft.people.splice(Number(btn.closest(".person-row").dataset.person), 1);
    saveDraftNow();
    render(true);
  },

  "photo-camera"() { openPhotoInput(cameraInput); },
  "photo-gallery"() { openPhotoInput(galleryInput); },
  "photo-remove"(btn) {
    current.draft.photos = current.draft.photos.filter((p) => p.id !== btn.dataset.id);
    saveDraftNow();
    render(true);
  },

  async finish() {
    // Turnos abertos antes de o app pedir os nomes.
    if (!current.shift_team || !current.shift_team.length) {
      actions["shift-edit"]();
      ctx.showToast("Informe quem está no turno antes de encerrar.", 4500);
      return;
    }
    const n = current.occurrences.length;
    if (!confirm(n
      ? `Encerrar o turno com ${countLabel(n)}? Depois disso não será possível alterar.`
      : "Encerrar o turno SEM ocorrências? Depois disso não será possível alterar.")) return;
    const report = current;
    const { profile, team, setLoading, showToast } = ctx;
    const finishedAt = new Date().toISOString();
    setLoading(true, "Gerando relatório...");
    try {
      const blob = await gerarPdfPortaria({
        report: { ...report, finished_at: finishedAt },
        colaborador: profile.full_name,
        equipe: team.name,
        occurrences: report.occurrences,
        getPhotos: async (o) => o.photos.map((p) => p.dataUrl)
      });
      report.finished_at = finishedAt;
      if (!(await saveLocal(report))) { report.finished_at = null; return; }
      const d = new Date(report.started_at);
      summary = {
        blob,
        text: `Turno ${TURNOS[report.shift]} de ${formatDate(report.started_at)}: ${countLabel(n)}.`,
        fileName: `Portaria_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${report.shift}.pdf`
      };
      current = null;
      render();
      sync();
    } catch (err) {
      console.error(err);
      showToast("Erro ao gerar o PDF. O turno continua aberto, tente novamente.");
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
      await navigator.share({ files: [file], title: "Relatório de Ocorrências", text: `Portaria - ${CONDO_NOME}` });
    } catch (err) {
      if (err && err.name !== "AbortError") ctx.showToast("Não foi possível compartilhar o relatório.");
    }
  },
  download() {
    const url = URL.createObjectURL(summary.blob);
    const a = document.createElement("a");
    a.href = url; a.download = summary.fileName;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  },
  "new-shift"() {
    summary = null;
    render();
  }
};

root.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (btn && ctx) actions[btn.dataset.action](btn);
});

function toLocalInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ---------------------------------------------------------
   RASCUNHO (gravado enquanto o porteiro escreve)
--------------------------------------------------------- */
let draftTimer = null;

function openDraft(draft) {
  current.draft = draft;
  saveDraftNow();
  render();
}
function saveDraftNow() {
  clearTimeout(draftTimer);
  saveLocal(current);
}

root.addEventListener("input", (e) => {
  const d = current && current.draft;
  if (!d) return;
  const { field, personField } = e.target.dataset;
  if (field) d[field] = e.target.value;
  else if (personField) d.people[Number(e.target.closest(".person-row").dataset.person)][personField] = e.target.value;
  else return;
  clearTimeout(draftTimer);
  const report = current;
  draftTimer = setTimeout(() => { if (reports.includes(report)) saveLocal(report); }, 500);
});

/* ---------------------------------------------------------
   FOTOS (câmera ou galeria: o relato pode ser feito depois)
--------------------------------------------------------- */
function openPhotoInput(input) {
  input.value = "";
  // O Android pode fechar a página enquanto a câmera está aberta: o
  // rascunho é gravado agora para ser retomado. Sem await, para o
  // navegador aceitar a abertura da câmera como resultado do toque.
  saveDraftNow();
  input.click();
}

// O carimbo de uma foto da galeria diz que ela foi anexada, porque a hora
// em que foi tirada não é conhecida.
async function addPhotos(input, stampPrefix) {
  const draft = current && current.draft;
  if (!draft || !input.files.length) return;
  const { setLoading, showToast, processPhoto } = ctx;
  const room = MAX_PHOTOS - draft.photos.length;
  const files = [...input.files].slice(0, room);
  const place = draft.location.trim();
  let failed = 0;
  setLoading(true, files.length > 1 ? "Processando fotos..." : "Processando foto...");
  for (const file of files) {
    try {
      const { dataUrl, thumb } = await processPhoto(file, new Date(), `Ocorrência${place ? " - " + place : ""}`, stampPrefix);
      draft.photos.push({ id: crypto.randomUUID(), dataUrl, thumb, uploaded: false });
    } catch (err) {
      console.error(err);
      failed++;
    }
  }
  saveDraftNow();
  render(true);
  setLoading(false);
  if (failed) showToast("Não foi possível processar a foto. Tente novamente ou escolha outra.");
  else if (input.files.length > room) showToast(`O limite é de ${MAX_PHOTOS} fotos: as demais não foram incluídas.`, 4500);
}

cameraInput.addEventListener("change", () => addPhotos(cameraInput, ""));
galleryInput.addEventListener("change", () => addPhotos(galleryInput, "Anexada da galeria em "));
