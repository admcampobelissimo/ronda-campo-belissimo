import { supabase } from "../supabase-client.js";
import { formatDateTime } from "../format.js";
import { gerarPdfFesta } from "../festas-pdf.js";
import {
  BUCKET, FASES, escapeHtml, money, eventLabel, resultText, hasProblem, changed,
  lossTotal, photoUrls, photoData, uploadPdf, pdfExists, removePdfs, qrHtml
} from "../festas-common.js";

const listEl = document.getElementById("listaFestas");
const filterEl = document.getElementById("filtroFestas");
const spaceSelect = document.getElementById("selectEspaco");
const configEl = document.getElementById("configEspaco");
const photoInput = document.getElementById("inputFotoItem");

let ui = null; // { showToast, setLoading }
let parties = [];
let spaces = [];
let photoItemId = null;

export function initFestasAdmin(helpers) {
  ui = helpers;
  document.querySelector('[data-tab="festas"]').addEventListener("click", () => { loadParties(); loadSpaces(); });
  filterEl.addEventListener("change", renderParties);
  listEl.addEventListener("click", onPartyClick);
  spaceSelect.addEventListener("change", renderSpace);
  configEl.addEventListener("click", onConfigClick);
  document.getElementById("btnCriarEspaco").addEventListener("click", createSpace);
  photoInput.addEventListener("change", changePhoto);
}

/* ---------------------------------------------------------
   CHECKLISTS FEITOS
--------------------------------------------------------- */
async function loadParties() {
  const { data, error } = await supabase.from("parties").select("*, party_inspections(*)")
    .order("created_at", { ascending: false }).limit(100);
  if (error) {
    console.error(error);
    parties = [];
    listEl.innerHTML = `<p class="admin-empty">Não foi possível carregar os checklists: ${escapeHtml(error.message)}</p>`;
    return;
  }
  parties = data;
  for (const p of parties) for (const i of p.party_inspections) p[i.phase] = i;
  renderParties();
}

const problemsOf = (inspection) => (inspection ? Object.values(inspection.results).filter(hasProblem).length : 0);
const changedOf = (p) => (p.saida ? p.items.filter((i) => changed(p.entrada.results[i.id], p.saida.results[i.id])) : []);

function statusHtml(p) {
  if (!p.entrada) return `<span>Entrega ainda não recebida do aparelho</span>`;
  if (!p.saida) {
    const n = problemsOf(p.entrada);
    return `<span>Aguardando devolução${n ? ` • ${n} com problema já na entrega` : ""}</span>`;
  }
  const n = changedOf(p).length;
  const total = lossTotal(p.items, p.entrada, p.saida);
  return n
    ? `<span class="occ-flag">Devolvido • ${n} ${n > 1 ? "itens mudaram" : "item mudou"}${total ? ` • ${money(total)}` : ""}</span>`
    : `<span>Devolvido sem novos problemas</span>`;
}

function renderParties() {
  const visible = parties.filter((p) =>
    filterEl.value === "abertas" ? !p.saida :
    filterEl.value === "problemas" ? changedOf(p).length > 0 : true);
  listEl.innerHTML = visible.length ? visible.map((p) => `
    <div class="card ronda-card shift-report" data-id="${p.id}">
      <div class="ronda-header" data-action="toggle">
        <div>
          <strong>${escapeHtml(p.space_name)} • ${escapeHtml(p.resident_name)}</strong>
          <span>${escapeHtml(p.unit)} • ${escapeHtml(eventLabel(p))}</span>
          <div>${statusHtml(p)}</div>
        </div>
        <div class="ronda-header-actions">
          ${p.entrada ? `<button type="button" class="btn-secondary-sm" data-action="pdf">Gerar PDF</button>` : ""}
          <button type="button" class="btn-danger-sm" data-action="delete">Excluir</button>
        </div>
      </div>
      <div class="ronda-items" hidden></div>
    </div>`).join("") : `<p class="admin-empty">Nenhum checklist para mostrar.</p>`;
}

async function renderDetails(p, el) {
  const inspections = ["entrada", "saida"].map((phase) => p[phase]).filter(Boolean);
  const urls = await photoUrls(inspections.flatMap((i) => Object.values(i.results).flatMap((r) => r.photo_paths || [])));
  el.innerHTML = inspections.map((i) => {
    const bad = p.items.filter((item) => hasProblem(i.results[item.id]));
    return `
      <div>
        <div class="ronda-item-title">${FASES[i.phase]}<span>${formatDateTime(i.finished_at).slice(0, 16)} • ${escapeHtml(i.employee_name)}</span></div>
        <p class="ronda-item-obs">${p.items.length - bad.length} de ${p.items.length} itens OK</p>
        <div class="func-actions festa-qr-acao"><button type="button" class="btn-secondary-sm" data-action="qr" data-phase="${i.phase}">QR code da ${FASES[i.phase].toLowerCase()}</button></div>
        <div data-qr></div>
        ${i.absent_reason ? `<p class="ronda-item-obs"><strong>Morador não presente:</strong> ${escapeHtml(i.absent_reason)}</p>` : ""}
        ${i.notes ? `<p class="ronda-item-obs"><strong>Observações:</strong> ${escapeHtml(i.notes)}</p>` : ""}
      </div>
      ${bad.map((item) => {
        const r = i.results[item.id];
        const photos = (r.photo_paths || []).map((path) => urls[path]).filter(Boolean);
        return `
          <div class="occ-item">
            <div class="ronda-item-title">${escapeHtml(item.name)}<span>${escapeHtml(resultText(r))} de ${item.quantity}</span></div>
            ${r.note ? `<p>${escapeHtml(r.note)}</p>` : ""}
            ${photos.length ? `<div class="photo-grid">${photos.map((u) => `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="Foto do problema"></a>`).join("")}</div>` : ""}
          </div>`;
      }).join("")}`;
  }).join("") || `<p class="admin-empty">Nada recebido ainda.</p>`;
}

async function onPartyClick(e) {
  const target = e.target.closest("[data-action]");
  const card = e.target.closest("[data-id]");
  if (!target || !card) return;
  const party = parties.find((p) => p.id === card.dataset.id);
  if (target.dataset.action === "toggle") {
    const el = card.querySelector(".ronda-items");
    el.hidden = !el.hidden;
    if (!el.hidden) await renderDetails(party, el);
  } else if (target.dataset.action === "pdf") {
    await downloadPdf(party);
  } else if (target.dataset.action === "qr") {
    await toggleQr(party, target.dataset.phase, target.parentElement.nextElementSibling);
  } else {
    await deleteParty(party);
  }
}

const makePdf = (p, saida) => gerarPdfFesta({
  party: p, entrada: p.entrada, saida: saida || null,
  getPhoto: (path) => photoData(path, "../"),
  logoUrl: "../assets/logo.png"
});

// Mostra o QR code; se a cópia do morador não existe (vistoria anterior ao
// QR code), gera e envia agora.
async function toggleQr(p, phase, box) {
  if (box.innerHTML) { box.innerHTML = ""; return; }
  ui.setLoading(true, "Preparando QR code...");
  try {
    const exists = await pdfExists(p[phase].id);
    if (exists === null) throw new Error("sem internet");
    if (!exists) await uploadPdf(p[phase].id, await makePdf(p, phase === "saida" ? p.saida : null));
    box.innerHTML = qrHtml(p[phase].id, phase);
  } catch (err) {
    console.error(err);
    ui.showToast("Não foi possível gerar o QR code: " + err.message, 4500);
  } finally {
    ui.setLoading(false);
  }
}

async function downloadPdf(p) {
  ui.setLoading(true, "Gerando PDF...");
  try {
    const blob = await makePdf(p, p.saida);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Checklist_${p.event_date}_${p.unit.replace(/[^\p{L}\p{N}]+/gu, "-")}.pdf`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (err) {
    console.error(err);
    ui.showToast("Erro ao gerar PDF: " + err.message);
  } finally {
    ui.setLoading(false);
  }
}

async function deleteParty(p) {
  if (!confirm(`Excluir o checklist de ${p.resident_name}? Isso apaga a entrega, a devolução, as assinaturas, as fotos e a cópia do morador (o QR code para de funcionar), e não pode ser desfeito.`)) return;
  ui.setLoading(true, "Excluindo...");
  try {
    // Primeiro a cópia pública: se falhar, nada foi apagado e dá para repetir.
    await removePdfs(p.party_inspections.map((i) => i.id));
    const { error } = await supabase.from("parties").delete().eq("id", p.id);
    if (error) throw error;
    const paths = p.party_inspections.flatMap((i) => Object.values(i.results).flatMap((r) => r.photo_paths || []));
    if (paths.length) {
      const { error: removeError } = await supabase.storage.from(BUCKET).remove(paths);
      if (removeError) console.error("Checklist excluído, mas falhou ao apagar as fotos:", removeError);
    }
    parties = parties.filter((x) => x !== p);
    renderParties();
    ui.showToast("Checklist excluído.");
  } catch (err) {
    ui.showToast("Erro ao excluir: " + err.message);
  } finally {
    ui.setLoading(false);
  }
}

/* ---------------------------------------------------------
   ESPAÇOS E ITENS
--------------------------------------------------------- */
async function loadSpaces(selectId = spaceSelect.value) {
  const { data, error } = await supabase.from("checklist_spaces").select("*, checklist_items(*)").order("name");
  if (error) {
    console.error(error);
    configEl.innerHTML = `<p class="admin-empty">Não foi possível carregar os espaços: ${escapeHtml(error.message)}</p>`;
    return;
  }
  spaces = data;
  for (const s of spaces) s.checklist_items.sort((a, b) => a.sort_order - b.sort_order);
  spaceSelect.innerHTML = spaces.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${s.checklist_items.length} itens)</option>`).join("");
  if (spaces.some((s) => s.id === selectId)) spaceSelect.value = selectId;
  await renderSpace();
}

const currentSpace = () => spaces.find((s) => s.id === spaceSelect.value);

function itemRowHtml(item, urls) {
  const id = item ? item.id : "novo";
  const v = item || { name: "", quantity: 1, unit_value: "", is_utensil: false };
  return `
    <div class="festa-config" data-item="${id}">
      ${item ? `<img src="${escapeHtml(urls[item.photo_path] || "../assets/icon-192.png")}" alt="">` : `<span></span>`}
      <div class="festa-config-campos">
        <div class="larga"><label for="nm-${id}">Item</label><input type="text" id="nm-${id}" data-f="name" value="${escapeHtml(v.name)}"></div>
        <div><label for="qt-${id}">Quantidade</label><input type="number" id="qt-${id}" data-f="quantity" min="1" value="${v.quantity}"></div>
        <div><label for="vl-${id}">Valor unitário (R$)</label><input type="text" inputmode="decimal" id="vl-${id}" data-f="unit_value" value="${v.unit_value === "" ? "" : Number(v.unit_value).toFixed(2).replace(".", ",")}"></div>
        <label class="festa-check larga"><input type="checkbox" data-f="is_utensil" ${v.is_utensil ? "checked" : ""}> É utensílio (só entra se o morador for usar)</label>
      </div>
      <div class="func-actions">
        ${item ? `
          <button type="button" class="btn-secondary-sm" data-action="save">Salvar</button>
          <button type="button" class="btn-secondary-sm" data-action="photo">Trocar foto</button>
          <button type="button" class="btn-danger-sm" data-action="remove">Excluir</button>`
        : `<button type="button" class="btn-secondary-sm" data-action="add">Adicionar item</button>`}
      </div>
    </div>`;
}

async function renderSpace() {
  const space = currentSpace();
  if (!space) { configEl.innerHTML = `<p class="admin-empty">Nenhum espaço cadastrado.</p>`; return; }
  const urls = await photoUrls(space.checklist_items.map((i) => i.photo_path), "../");
  if (space !== currentSpace()) return;
  configEl.innerHTML = `
    <p class="subtitle">As mudanças valem para as próximas entregas. O que o morador já assinou não muda.</p>
    <label for="termoEspaco">Termo que o morador assina</label>
    <textarea id="termoEspaco" rows="7">${escapeHtml(space.terms)}</textarea>
    <div class="func-actions"><button type="button" class="btn-secondary-sm" data-action="terms">Salvar termo</button></div>
    <h2>Novo item</h2>
    ${itemRowHtml(null, urls)}
    <h2>Itens (${space.checklist_items.length})</h2>
    <div class="admin-list">${space.checklist_items.map((i) => itemRowHtml(i, urls)).join("")}</div>`;
}

// "1.051,90", "1051,90" e "1051.90" viram 1051.9; NaN se não for um valor.
function parseMoney(text) {
  let s = text.replace(/[R$\s]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
  return /^\d+(\.\d{1,2})?$/.test(s) ? Number(s) : NaN;
}

function readItem(row) {
  const f = (name) => row.querySelector(`[data-f="${name}"]`);
  const item = {
    name: f("name").value.trim(),
    quantity: Number(f("quantity").value),
    unit_value: parseMoney(f("unit_value").value),
    is_utensil: f("is_utensil").checked
  };
  const problem =
    !item.name ? "Informe o nome do item." :
    !Number.isInteger(item.quantity) || item.quantity < 1 ? "A quantidade precisa ser um número a partir de 1." :
    isNaN(item.unit_value) ? "Informe o valor, por exemplo 1.051,90." : null;
  if (problem) { ui.showToast(problem); return null; }
  return item;
}

async function save(query, message) {
  const { error } = await query;
  if (error) { ui.showToast("Erro ao salvar: " + error.message, 4500); return false; }
  ui.showToast(message);
  return true;
}

async function onConfigClick(e) {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const space = currentSpace();
  const row = btn.closest("[data-item]");
  const item = row && space.checklist_items.find((i) => i.id === row.dataset.item);
  const action = btn.dataset.action;

  if (action === "photo") {
    photoItemId = item.id;
    photoInput.value = "";
    photoInput.click();
    return;
  }
  if (action === "remove" && !confirm(`Excluir "${item.name}" da lista?`)) return;
  btn.disabled = true;
  if (action === "terms") {
    const terms = document.getElementById("termoEspaco").value.trim();
    if (await save(supabase.from("checklist_spaces").update({ terms }).eq("id", space.id), "Termo salvo.")) space.terms = terms;
  } else if (action === "save") {
    const values = readItem(row);
    if (values && await save(supabase.from("checklist_items").update(values).eq("id", item.id), "Item salvo.")) Object.assign(item, values);
  } else if (action === "add") {
    const values = readItem(row);
    const last = Math.max(0, ...space.checklist_items.map((i) => i.sort_order));
    if (values && await save(supabase.from("checklist_items").insert({ ...values, space_id: space.id, sort_order: last + 1 }), "Item adicionado. Ele está no fim da lista.")) await loadSpaces();
  } else if (action === "remove") {
    if (await save(supabase.from("checklist_items").delete().eq("id", item.id), "Item excluído.")) await loadSpaces();
  }
  btn.disabled = false;
}

async function createSpace() {
  const input = document.getElementById("novoEspacoNome");
  const name = input.value.trim();
  if (!name) { ui.showToast("Informe o nome do espaço."); return; }
  const { data, error } = await supabase.from("checklist_spaces").insert({ name }).select().single();
  if (error) {
    ui.showToast(error.code === "23505" ? "Já existe um espaço com esse nome." : "Erro ao criar: " + error.message);
    return;
  }
  input.value = "";
  ui.showToast("Espaço criado. Agora cadastre os itens dele.");
  await loadSpaces(data.id);
}

// Foto do item: reduzida e com fundo branco, como as do cadastro original.
async function shrink(file) {
  const source = await createImageBitmap(file, { imageOrientation: "from-image" });
  const size = 400;
  const scale = Math.min(size / source.width, size / source.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, size, size);
  const w = source.width * scale, h = source.height * scale;
  g.drawImage(source, (size - w) / 2, (size - h) / 2, w, h);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
}

async function changePhoto() {
  const file = photoInput.files[0];
  if (!file) return;
  ui.setLoading(true, "Enviando foto...");
  try {
    // Caminho sempre novo: checklists já assinados continuam com a foto da época.
    const path = `itens/${crypto.randomUUID()}.jpg`;
    const { error } = await supabase.storage.from(BUCKET).upload(path, await shrink(file), { contentType: "image/jpeg" });
    if (error) throw error;
    const { error: updateError } = await supabase.from("checklist_items").update({ photo_path: path }).eq("id", photoItemId);
    if (updateError) throw updateError;
    const [url] = Object.values(await photoUrls([path]));
    const item = currentSpace().checklist_items.find((i) => i.id === photoItemId);
    if (item) item.photo_path = path;
    const img = configEl.querySelector(`[data-item="${photoItemId}"] img`);
    if (img && url) img.src = url;
    ui.showToast("Foto trocada.");
  } catch (err) {
    console.error(err);
    ui.showToast("Não foi possível trocar a foto: " + err.message, 4500);
  } finally {
    ui.setLoading(false);
  }
}
