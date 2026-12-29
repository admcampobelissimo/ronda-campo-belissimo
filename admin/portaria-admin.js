import { supabase } from "../supabase-client.js";
import { formatDate, formatTime } from "../format.js";
import { gerarPdfPortaria } from "../portaria-pdf.js";
import { TURNOS, escapeHtml, countLabel, pendingLabel, occurrenceBodyHtml } from "../portaria-common.js";

const BUCKET = "ronda-photos";
const listEl = document.getElementById("listaPortaria");
const filterEl = document.getElementById("filtroPortaria");

let ui = null; // { showToast, setLoading }
let reports = [];

export function initPortariaAdmin(helpers) {
  ui = helpers;
  document.querySelector('[data-tab="portaria"]').addEventListener("click", load);
  filterEl.addEventListener("change", render);
  listEl.addEventListener("click", onClick);
}

async function load() {
  const { data, error } = await supabase
    .from("shift_reports")
    .select("id, shift, shift_team, started_at, finished_at, profiles(full_name), teams(name), shift_occurrences(*)")
    .order("started_at", { ascending: false })
    .limit(100);
  if (error) {
    console.error(error);
    reports = [];
    listEl.innerHTML = `<p class="admin-empty">Não foi possível carregar os turnos: ${escapeHtml(error.message)}</p>`;
    return;
  }
  reports = data || [];
  for (const r of reports) r.shift_occurrences.sort((a, b) => new Date(a.occurred_at) - new Date(b.occurred_at));
  render();
}

const pendingOf = (r) => r.shift_occurrences.filter((o) => o.status === "pendente").length;

function statusLine(r) {
  const n = r.shift_occurrences.length;
  if (!n) return `<span>${r.finished_at ? "Sem ocorrências" : "Nenhuma ocorrência até agora"}</span>`;
  const pending = pendingOf(r);
  return `<span class="${pending ? "occ-flag" : ""}">${countLabel(n)}${pending ? ` • ${pendingLabel(pending)}` : " • tudo resolvido"}</span>`;
}

function render() {
  const visible = reports.filter((r) =>
    filterEl.value === "ocorrencias" ? r.shift_occurrences.length > 0 :
    filterEl.value === "pendentes" ? pendingOf(r) > 0 : true);
  listEl.innerHTML = visible.length ? visible.map((r) => `
    <div class="card ronda-card shift-report" data-id="${r.id}">
      <div class="ronda-header" data-action="toggle">
        <div>
          <strong>${escapeHtml(r.profiles ? r.profiles.full_name : "—")}</strong>
          <span>${formatDate(r.started_at)} • ${TURNOS[r.shift]} • ${r.finished_at ? `encerrado às ${formatTime(r.finished_at)}` : "em andamento"}</span>
          <div data-status>${statusLine(r)}</div>
        </div>
        <div class="ronda-header-actions">
          <button type="button" class="btn-secondary-sm" data-action="pdf">Gerar PDF</button>
          <button type="button" class="btn-danger-sm" data-action="delete">Excluir</button>
        </div>
      </div>
      <div class="ronda-items" hidden></div>
    </div>`).join("") : `<p class="admin-empty">Nenhum turno para mostrar.</p>`;
}

async function signedUrls(paths) {
  if (!paths.length) return [];
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(paths, 3600);
  if (error) throw error;
  return data.map((d) => d.signedUrl).filter(Boolean);
}

async function renderItems(report, el) {
  const team = `<p class="ronda-item-obs"><strong>No turno:</strong> ${escapeHtml((report.shift_team || []).join(", ") || "não informado")}</p>`;
  if (!report.shift_occurrences.length) {
    el.innerHTML = `${team}<p class="admin-empty">Nenhuma ocorrência neste turno.</p>`;
    return;
  }
  el.innerHTML = `<p class="admin-empty">Carregando...</p>`;
  const html = await Promise.all(report.shift_occurrences.map(async (o) => {
    let photos;
    try {
      const urls = await signedUrls(o.photo_paths);
      photos = urls.length ? `<div class="photo-grid">${urls.map((u) => `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="Foto da ocorrência"></a>`).join("")}</div>` : "";
    } catch (err) {
      console.error(err);
      photos = `<p class="admin-empty">Não foi possível carregar as fotos.</p>`;
    }
    return `
      <div class="occ-item" data-occ="${o.id}">
        <div class="ronda-item-title">${escapeHtml(o.category)}<span>${formatDate(o.occurred_at)} ${formatTime(o.occurred_at)}</span></div>
        ${occurrenceBodyHtml(o)}
        ${photos}
        ${report.finished_at ? `<div class="func-actions"><button type="button" class="btn-secondary-sm" data-action="status">${o.status === "pendente" ? "Marcar como resolvido" : "Marcar como necessário outras ações"}</button></div>` : ""}
      </div>`;
  }));
  el.innerHTML = team + html.join("");
}

async function onClick(e) {
  const target = e.target.closest("[data-action]");
  const card = e.target.closest(".shift-report");
  if (!target || !card) return;
  const report = reports.find((r) => r.id === card.dataset.id);
  const itemsEl = card.querySelector(".ronda-items");

  if (target.dataset.action === "toggle") {
    itemsEl.hidden = !itemsEl.hidden;
    if (!itemsEl.hidden) await renderItems(report, itemsEl);
  } else if (target.dataset.action === "pdf") {
    await downloadPdf(report);
  } else if (target.dataset.action === "delete") {
    await deleteReport(report);
  } else if (target.dataset.action === "status") {
    const o = report.shift_occurrences.find((x) => x.id === target.closest("[data-occ]").dataset.occ);
    const status = o.status === "pendente" ? "resolvido" : "pendente";
    target.disabled = true;
    const { error } = await supabase.from("shift_occurrences").update({ status }).eq("id", o.id);
    target.disabled = false;
    if (error) { ui.showToast("Erro ao atualizar: " + error.message); return; }
    o.status = status;
    card.querySelector("[data-status]").innerHTML = statusLine(report);
    await renderItems(report, itemsEl);
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function downloadPdf(r) {
  ui.setLoading(true, "Gerando PDF...");
  try {
    const blob = await gerarPdfPortaria({
      report: r,
      colaborador: r.profiles ? r.profiles.full_name : "—",
      equipe: r.teams ? r.teams.name : "—",
      occurrences: r.shift_occurrences,
      getPhotos: (o) => Promise.all(o.photo_paths.map(async (path) => {
        const { data, error } = await supabase.storage.from(BUCKET).download(path);
        if (error) throw error;
        return blobToDataUrl(data);
      })),
      logoUrl: "../assets/logo.png"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Portaria_${formatDate(r.started_at).split("/").reverse().join("-")}_${r.shift}.pdf`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (err) {
    console.error(err);
    ui.showToast("Erro ao gerar PDF: " + err.message);
  } finally {
    ui.setLoading(false);
  }
}

async function deleteReport(r) {
  if (!confirm("Excluir este turno? Isso apaga todas as ocorrências e fotos dele, e não pode ser desfeito.")) return;
  ui.setLoading(true, "Excluindo turno...");
  try {
    const { error } = await supabase.from("shift_reports").delete().eq("id", r.id);
    if (error) throw error;
    const paths = r.shift_occurrences.flatMap((o) => o.photo_paths);
    if (paths.length) {
      const { error: removeError } = await supabase.storage.from(BUCKET).remove(paths);
      if (removeError) console.error("Turno excluído, mas falhou ao apagar as fotos:", removeError);
    }
    reports = reports.filter((x) => x !== r);
    render();
    ui.showToast("Turno excluído.");
  } catch (err) {
    ui.showToast("Erro ao excluir turno: " + err.message);
  } finally {
    ui.setLoading(false);
  }
}
