import { formatDate, formatDateTime, formatTime } from "./format.js";
import { CONDO_NOME } from "./config.js";
import { loadImageAsBase64, recolorLogo } from "./pdf-report.js";
import { TURNOS, GRAVIDADES, SITUACOES, personLabel } from "./portaria-common.js";

const NAVY = [11, 37, 69];
const GOLD = [182, 141, 64];
const GOLD_LIGHT = [212, 176, 106];
const RED = [192, 57, 43];
const GREEN = [46, 125, 79];
const SEVERITY_COLOR = { baixa: [100, 116, 139], media: [166, 116, 20], alta: RED };
const TITLE = "Relatório de Ocorrências";

function loadImage(dataUrl) {
  return new Promise((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = dataUrl;
  });
}

// PDF de um turno da portaria. Usado pelo porteiro (fotos locais) e pelo
// administrador (fotos do Storage): quem chama decide via getPhotos.
//
// report: { shift, shift_team, started_at, finished_at }
// occurrences: linhas no formato da tabela shift_occurrences
// getPhotos: async (occurrence) => [dataUrl, ...]
export async function gerarPdfPortaria({ report, colaborador, equipe, occurrences, getPhotos, logoUrl = "assets/logo.png" }) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = 210, pageH = 297, margin = 15, contentW = pageW - margin * 2;
  const bandH = 16, bottom = pageH - 16;
  let y = 32;

  const list = [...occurrences].sort((a, b) => new Date(a.occurred_at) - new Date(b.occurred_at));

  function font(style, size, color) {
    doc.setFont(undefined, style);
    doc.setFontSize(size);
    doc.setTextColor(...color);
  }
  function ensureSpace(h) {
    if (y + h > bottom) { doc.addPage(); y = bandH + 12; }
  }
  function sectionTitle(text) {
    ensureSpace(24);
    font("bold", 13, NAVY);
    doc.text(text, margin, y);
    y += 7;
  }
  function labeled(label, value) {
    if (!value) return;
    font("bold", 9.5, NAVY);
    const labelW = doc.getTextWidth(label + ":") + 2;
    font("normal", 9.5, [50, 50, 50]);
    const lines = doc.splitTextToSize(String(value), contentW - labelW);
    lines.forEach((line, i) => {
      ensureSpace(4.6);
      if (i === 0) { font("bold", 9.5, NAVY); doc.text(label + ":", margin, y); }
      font("normal", 9.5, [50, 50, 50]);
      doc.text(line, margin + labelW, y);
      y += 4.6;
    });
    y += 1;
  }

  /* ---------------- CAPA ---------------- */
  const logoData = await loadImageAsBase64(logoUrl).catch(() => null);
  if (logoData) {
    const logoW = 90, logoH = logoW * (186 / 1214);
    doc.addImage(logoData, "PNG", margin, y, logoW, logoH);
    y += logoH + 10;
  }
  font("bold", 20, NAVY);
  doc.text(TITLE, margin, y);
  y += 8;
  font("normal", 12, [90, 90, 90]);
  doc.text(CONDO_NOME, margin, y);
  y += 10;

  const pendentes = list.filter((o) => o.status === "pendente").length;
  [
    ["Data", formatDate(report.started_at)],
    ["Turno", TURNOS[report.shift]],
    ["Pessoas no turno", (report.shift_team || []).join(", ") || "Não informado"],
    ["Registrado por", colaborador],
    ["Equipe", equipe],
    ["Livro aberto em", formatDateTime(report.started_at)],
    ["Livro encerrado em", report.finished_at ? formatDateTime(report.finished_at) : "Turno em andamento"],
    ["Ocorrências", list.length ? `${list.length} (${pendentes} pendente${pendentes === 1 ? "" : "s"})` : "Nenhuma"]
  ].forEach(([label, value]) => {
    font("bold", 11.5, NAVY);
    doc.text(label + ":", margin, y);
    font("normal", 11.5, [60, 60, 60]);
    const lines = doc.splitTextToSize(String(value), contentW - 45);
    doc.text(lines, margin + 45, y);
    y += 7.5 + (lines.length - 1) * 5;
  });
  y += 5;

  if (list.length === 0) {
    doc.setDrawColor(...GREEN);
    doc.setFillColor(232, 244, 237);
    doc.roundedRect(margin, y, contentW, 18, 2, 2, "FD");
    font("bold", 12, GREEN);
    doc.text(report.finished_at ? "Turno encerrado sem ocorrências." : "Nenhuma ocorrência registrada até o momento.", pageW / 2, y + 11, { align: "center" });
    y += 26;
  } else {
    /* ---------------- RESUMO ---------------- */
    sectionTitle("Resumo do turno");
    const cols = [["Nº", 8], ["Hora", 14], ["Tipo", 62], ["Local", 52], ["Gravidade", 21], ["Situação", 23]];
    const header = () => {
      doc.setFillColor(...NAVY);
      doc.rect(margin, y, contentW, 7, "F");
      font("bold", 8.5, [255, 255, 255]);
      let x = margin + 2;
      cols.forEach(([label, w]) => { doc.text(label, x, y + 4.8); x += w; });
      y += 7;
    };
    header();
    list.forEach((o, i) => {
      font("normal", 8.5, [40, 40, 40]);
      const cells = [
        String(i + 1), formatTime(o.occurred_at), o.category, o.location, GRAVIDADES[o.severity], SITUACOES[o.status]
      ].map((text, c) => doc.splitTextToSize(text, cols[c][1] - 2));
      const rowH = Math.max(...cells.map((c) => c.length)) * 3.7 + 2.6;
      if (y + rowH > bottom) { ensureSpace(rowH); header(); }
      let x = margin + 2;
      cells.forEach((lines, c) => {
        const color = c === 4 ? SEVERITY_COLOR[o.severity] : c === 5 ? (o.status === "pendente" ? RED : GREEN) : [40, 40, 40];
        font(c >= 4 ? "bold" : "normal", 8.5, color);
        doc.text(lines, x, y + 4);
        x += cols[c][1];
      });
      y += rowH;
      doc.setDrawColor(225);
      doc.line(margin, y, pageW - margin, y);
    });
    y += 11;

    /* ---------------- DETALHES ---------------- */
    sectionTitle("Detalhes");
    for (const [i, o] of list.entries()) {
      ensureSpace(36);
      font("bold", 11, NAVY);
      const head = doc.splitTextToSize(`${i + 1}. ${o.category}`, contentW);
      doc.text(head, margin, y);
      y += head.length * 4.8;
      font("bold", 9, SEVERITY_COLOR[o.severity]);
      const sev = `Gravidade ${GRAVIDADES[o.severity].toLowerCase()}`;
      doc.text(sev, margin, y);
      const sevW = doc.getTextWidth(sev);
      font("bold", 9, o.status === "pendente" ? RED : GREEN);
      doc.text(SITUACOES[o.status], margin + sevW + 6, y);
      y += 6;

      labeled("Data e hora", `${formatDate(o.occurred_at)} ${formatTime(o.occurred_at)}`);
      labeled("Local", o.location);
      labeled("Descrição", o.description);
      labeled("Envolvidos", (o.people || []).map(personLabel).join("; "));
      labeled("Providência", o.action_taken);
      labeled("Avisado", o.notified);

      // Fotos lado a lado (até 2 por linha), mantendo a proporção original.
      const images = [];
      for (const dataUrl of await getPhotos(o)) {
        const img = await loadImage(dataUrl);
        if (img) images.push({ dataUrl, img });
      }
      for (let p = 0; p < images.length; p += 2) {
        const row = images.slice(p, p + 2).map(({ dataUrl, img }) => {
          const scale = Math.min(86 / img.naturalWidth, 70 / img.naturalHeight);
          return { dataUrl, w: img.naturalWidth * scale, h: img.naturalHeight * scale };
        });
        const rowH = Math.max(...row.map((r) => r.h));
        ensureSpace(rowH + 4);
        row.forEach((r, c) => doc.addImage(r.dataUrl, "JPEG", margin + c * 94, y, r.w, r.h));
        y += rowH + 4;
      }

      y += 2;
      doc.setDrawColor(225);
      doc.line(margin, y, pageW - margin, y);
      y += 8;
    }
  }

  /* ---------------- FAIXA E RODAPÉ ---------------- */
  const whiteLogo = logoData ? await recolorLogo(logoData, "#ffffff").catch(() => null) : null;
  const total = doc.internal.getNumberOfPages();
  for (let i = 1; i <= total; i++) {
    doc.setPage(i);
    doc.setFillColor(...NAVY);
    doc.rect(0, 0, pageW, bandH, "F");
    doc.setFillColor(...GOLD);
    doc.rect(0, bandH, pageW, 0.9, "F");
    if (i > 1) {
      if (whiteLogo) doc.addImage(whiteLogo, "PNG", margin, (bandH - 8.5) / 2, 8.5 * (1214 / 186), 8.5);
      font("normal", 9, GOLD_LIGHT);
      doc.text(TITLE, pageW - margin, bandH / 2 + 1.5, { align: "right" });
    }
    font("normal", 8, [140, 140, 140]);
    doc.text(`${CONDO_NOME} — ${TITLE}`, margin, pageH - 8);
    doc.text(`Página ${i}/${total}`, pageW - margin, pageH - 8, { align: "right" });
  }
  return doc.output("blob");
}
