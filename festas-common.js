// Regras e textos do checklist de festas, usados pelo app, pelo painel do
// administrador e pelo PDF.
import { supabase } from "./supabase-client.js";
import { qrSvg } from "./qrcode.js";
import { escapeHtml } from "./portaria-common.js";

export { escapeHtml };

export const BUCKET = "checklist-photos";
const PDF_BUCKET = "checklist-pdf"; // público: quem tem o link abre
export const FASES = { entrada: "Entrega", saida: "Devolução" };
export const PROBLEMAS = { falta: "Falta", danificado: "Danificado", sujo: "Sujo" };

export const money = (v) => Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

// event_date é só data ("2026-12-31"): passar por new Date() mudaria o dia.
export const eventDate = (s) => s.split("-").reverse().join("/");
export const eventLabel = (p) => `${eventDate(p.event_date)}, ${p.start_time}${p.end_time ? ` às ${p.end_time}` : ""}`;

export function resultText(r) {
  if (!r) return "—";
  return r.status === "ok" ? "OK" : `${PROBLEMAS[r.kind]}: ${r.affected}`;
}

export const hasProblem = (r) => Boolean(r) && r.status === "problema";

// Sujeira não entra no valor do item: a taxa de limpeza está no termo.
const lost = (r) => (hasProblem(r) && r.kind !== "sujo" ? r.affected : 0);

// Unidades perdidas ou danificadas durante a festa (sem contar o que já
// estava assim na entrega).
export const newLoss = (before, after) => Math.max(0, lost(after) - lost(before));

export function lossTotal(items, entrada, saida) {
  if (!saida) return 0;
  return items.reduce((sum, i) => sum + newLoss(entrada && entrada.results[i.id], saida.results[i.id]) * i.unit_value, 0);
}

// A devolução está diferente da entrega neste item?
export function changed(before, after) {
  if (!hasProblem(after)) return false;
  return !hasProblem(before) || before.kind !== after.kind || after.affected > before.affected;
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/* Cópia do morador: um PDF por vistoria, com o id dela como nome. */
export const pdfName = (inspectionId) => `${inspectionId}.pdf`;
const pdfUrl = (inspectionId) => supabase.storage.from(PDF_BUCKET).getPublicUrl(pdfName(inspectionId)).data.publicUrl;

export async function uploadPdf(inspectionId, blob) {
  const { error } = await supabase.storage.from(PDF_BUCKET).upload(pdfName(inspectionId), blob, { contentType: "application/pdf" });
  if (error && !/already exists/i.test(error.message)) throw error;
}

export async function removePdfs(inspectionIds) {
  if (!inspectionIds.length) return;
  const { error } = await supabase.storage.from(PDF_BUCKET).remove(inspectionIds.map(pdfName));
  if (error) throw error;
}

// true, false, ou null se não deu para saber (sem internet).
export async function pdfExists(inspectionId) {
  try {
    return (await fetch(pdfUrl(inspectionId), { method: "HEAD", cache: "no-store" })).ok;
  } catch (err) {
    return null;
  }
}

export function qrHtml(inspectionId, phase) {
  const url = pdfUrl(inspectionId);
  return `
    <div class="qr-box">
      <strong>Cópia do morador: ${FASES[phase].toLowerCase()}</strong>
      ${qrSvg(url)}
      <p>Aponte a câmera do celular para abrir o PDF.</p>
      <a href="${escapeHtml(url)}" target="_blank" rel="noopener">Abrir o link</a>
    </div>`;
}

const isSiteFile = (path) => path.startsWith("assets/");

// Endereços para mostrar fotos: { caminho: url }. base = "" no app e "../" no painel.
export async function photoUrls(paths, base = "") {
  const urls = {};
  const stored = [];
  for (const p of new Set(paths.filter(Boolean))) {
    if (isSiteFile(p)) urls[p] = base + p;
    else stored.push(p);
  }
  if (stored.length) {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(stored, 3600);
    if (error) console.error("Falha ao carregar fotos do checklist:", error);
    else data.forEach((d, i) => { if (d.signedUrl) urls[stored[i]] = d.signedUrl; });
  }
  return urls;
}

// Conteúdo de uma foto, para o PDF. Null se não der para carregar.
export async function photoData(path, base = "") {
  try {
    if (isSiteFile(path)) {
      const res = await fetch(base + path);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await blobToDataUrl(await res.blob());
    }
    const { data, error } = await supabase.storage.from(BUCKET).download(path);
    if (error) throw error;
    return await blobToDataUrl(data);
  } catch (err) {
    console.error("Foto indisponível:", path, err);
    return null;
  }
}
