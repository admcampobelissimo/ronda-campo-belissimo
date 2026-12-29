import { formatDateTime } from "./format.js";
import { CONDO_NOME } from "./config.js";
import { loadImageAsBase64, recolorLogo } from "./pdf-report.js";
import { FASES, money, eventLabel, resultText, hasProblem, changed, newLoss, lossTotal } from "./festas-common.js";

const NAVY = [11, 37, 69];
const GOLD = [182, 141, 64];
const GOLD_LIGHT = [212, 176, 106];
const RED = [192, 57, 43];
const GREEN = [46, 125, 79];
const TEXT = [50, 50, 50];

function loadImage(dataUrl) {
  return new Promise((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = dataUrl;
  });
}

// PDF do checklist de um espaço: só a entrega, ou entrega e devolução juntas.
//
// party: linha de parties; entrada/saida: linhas de party_inspections (saida pode ser null)
// getPhoto: async (caminho) => dataUrl ou null
export async function gerarPdfFesta({ party, entrada, saida, getPhoto, logoUrl = "assets/logo.png" }) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4", compress: true });
  const pageW = 210, pageH = 297, margin = 15, contentW = pageW - margin * 2;
  const bandH = 16, bottom = pageH - 16;
  const title = `Checklist - ${party.space_name}`;
  const phases = [["entrada", entrada], ["saida", saida]].filter(([, i]) => i);
  let y = 32;

  function font(style, size, color) {
    doc.setFont(undefined, style);
    doc.setFontSize(size);
    doc.setTextColor(...color);
  }
  function ensureSpace(h) {
    if (y + h > bottom) { doc.addPage(); y = bandH + 12; return true; }
    return false;
  }
  function sectionTitle(text, needed = 24) {
    ensureSpace(needed);
    font("bold", 13, NAVY);
    doc.text(text, margin, y);
    y += 7;
  }
  function paragraph(text, size = 9.5, color = TEXT) {
    font("normal", size, color);
    for (const line of doc.splitTextToSize(text, contentW)) {
      if (ensureSpace(4.6)) font("normal", size, color);
      doc.text(line, margin, y);
      y += 4.6;
    }
  }

  /* ---------------- CAPA ---------------- */
  const logoData = await loadImageAsBase64(logoUrl).catch(() => null);
  if (logoData) {
    const logoW = 90, logoH = logoW * (186 / 1214);
    doc.addImage(logoData, "PNG", margin, y, logoW, logoH);
    y += logoH + 10;
  }
  font("bold", 20, NAVY);
  doc.text(title, margin, y);
  y += 8;
  font("normal", 12, [90, 90, 90]);
  doc.text(CONDO_NOME, margin, y);
  y += 10;

  [
    ["Morador", party.resident_name],
    ["Unidade", party.unit],
    ["Festa", eventLabel(party)],
    ["Utensílios", party.uses_utensils ? "Incluídos" : "O morador não vai usar"],
    ...phases.map(([phase, i]) => [FASES[phase], `${formatDateTime(i.finished_at).slice(0, 16)}, por ${i.employee_name}`]),
    ...(saida ? [] : [["Devolução", "Ainda não realizada"]])
  ].forEach(([label, value]) => {
    font("bold", 11, NAVY);
    doc.text(label + ":", margin, y);
    font("normal", 11, [60, 60, 60]);
    const lines = doc.splitTextToSize(String(value), contentW - 32);
    doc.text(lines, margin + 32, y);
    y += 7 + (lines.length - 1) * 5;
  });
  y += 4;

  /* ---------------- O QUE MUDOU ---------------- */
  if (saida) {
    const diff = party.items.filter((i) => changed(entrada.results[i.id], saida.results[i.id]));
    if (!diff.length) {
      doc.setDrawColor(...GREEN);
      doc.setFillColor(232, 244, 237);
      doc.roundedRect(margin, y, contentW, 14, 2, 2, "FD");
      font("bold", 11.5, GREEN);
      doc.text("Devolvido sem novos problemas em relação à entrega.", pageW / 2, y + 9, { align: "center" });
      y += 23;
    } else {
      sectionTitle("O que mudou depois da festa");
      for (const item of diff) {
        const loss = newLoss(entrada.results[item.id], saida.results[item.id]);
        const text = `${item.name}: ${resultText(saida.results[item.id])}` +
          (loss ? ` (${loss} x ${money(item.unit_value)} = ${money(loss * item.unit_value)})` : "");
        font("bold", 10, RED);
        const lines = doc.splitTextToSize(text, contentW);
        if (ensureSpace(lines.length * 5)) font("bold", 10, RED);
        doc.text(lines, margin, y);
        y += lines.length * 5;
      }
      const total = lossTotal(party.items, entrada, saida);
      if (total) {
        y += 2;
        ensureSpace(12);
        font("bold", 11, NAVY);
        doc.text(`Valor de referência dos itens que faltaram ou foram danificados: ${money(total)}`, margin, y);
        y += 5;
        font("normal", 8.5, [110, 110, 110]);
        doc.text("Calculado pelo valor unitário. Taxas de limpeza, se houver, seguem o termo.", margin, y);
        y += 5;
      }
      y += 6;
    }
  }

  /* ---------------- ITENS ---------------- */
  const rowH = 14;
  const x = { name: margin + 16, qty: margin + 82, value: margin + 96, entrada: margin + 122, saida: margin + 152 };
  const header = () => {
    doc.setFillColor(...NAVY);
    doc.rect(margin, y, contentW, 7, "F");
    font("bold", 8.5, [255, 255, 255]);
    doc.text("Item", x.name, y + 4.8);
    doc.text("Qtd.", x.qty, y + 4.8);
    doc.text("Valor unit.", x.value, y + 4.8);
    doc.text(FASES.entrada, x.entrada, y + 4.8);
    doc.text(FASES.saida, x.saida, y + 4.8);
    y += 7;
  };
  sectionTitle("Itens conferidos", 40);
  header();
  const pictures = await Promise.all(party.items.map((i) => (i.photo_path ? getPhoto(i.photo_path) : null)));
  for (const [n, item] of party.items.entries()) {
    if (ensureSpace(rowH)) header();
    const img = pictures[n] && await loadImage(pictures[n]);
    if (img) {
      const scale = Math.min(12 / img.naturalWidth, 12 / img.naturalHeight);
      const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
      doc.addImage(pictures[n], "JPEG", margin + 1 + (12 - w) / 2, y + 1 + (12 - h) / 2, w, h);
    }
    font("normal", 9.5, TEXT);
    const name = doc.splitTextToSize(item.name, 62).slice(0, 2);
    doc.text(name, x.name, y + (name.length > 1 ? 6 : 8.2));
    doc.text(String(item.quantity), x.qty, y + 8.2);
    doc.text(money(item.unit_value), x.value, y + 8.2);
    for (const [phase, inspection] of phases) {
      const r = inspection.results[item.id];
      font("bold", 9, hasProblem(r) ? RED : GREEN);
      doc.text(resultText(r), x[phase], y + 8.2);
    }
    y += rowH;
    doc.setDrawColor(225);
    doc.line(margin, y, pageW - margin, y);
  }
  y += 11;

  /* ---------------- PROBLEMAS (com observação e fotos) ---------------- */
  for (const [phase, inspection] of phases) {
    const list = party.items.filter((i) => hasProblem(inspection.results[i.id]));
    if (list.length) {
      sectionTitle(`Problemas na ${FASES[phase].toLowerCase()}`, 34);
      for (const item of list) {
        const r = inspection.results[item.id];
        ensureSpace(14);
        font("bold", 10, NAVY);
        doc.text(doc.splitTextToSize(`${item.name}: ${resultText(r)} de ${item.quantity}`, contentW)[0], margin, y);
        y += 5;
        if (r.note) paragraph(r.note);
        const paths = r.photo_paths || [];
        const images = [];
        let missing = 0;
        for (const path of paths) {
          const data = await getPhoto(path);
          const img = data && await loadImage(data);
          if (img) images.push({ data, img }); else missing++;
        }
        if (images.length) {
          const row = images.map(({ data, img }) => {
            const scale = Math.min(57 / img.naturalWidth, 57 / img.naturalHeight);
            return { data, w: img.naturalWidth * scale, h: img.naturalHeight * scale };
          });
          const h = Math.max(...row.map((p) => p.h));
          ensureSpace(h + 4);
          row.forEach((p, c) => doc.addImage(p.data, "JPEG", margin + c * 61, y, p.w, p.h));
          y += h + 5;
        }
        if (missing) paragraph(`${missing} foto(s) não puderam ser carregadas neste PDF. Gere de novo com internet.`, 8.5, RED);
        y += 3;
      }
      y += 4;
    }
    if (inspection.notes) {
      sectionTitle(`Observações da ${FASES[phase].toLowerCase()}`);
      paragraph(inspection.notes);
      y += 7;
    }
  }

  /* ---------------- TERMO E ASSINATURAS ---------------- */
  if (party.terms) {
    sectionTitle("Termo de responsabilidade", 40);
    paragraph(party.terms);
    y += 8;
  }
  for (const [phase, inspection] of phases) {
    ensureSpace(52);
    font("bold", 11, NAVY);
    doc.text(FASES[phase], margin, y);
    y += 4;
    if (inspection.signature) {
      doc.addImage(inspection.signature, "PNG", margin, y, 75, 30);
    } else {
      font("normal", 9.5, RED);
      doc.text(doc.splitTextToSize(`Morador não presente: ${inspection.absent_reason}`, 80), margin, y + 8);
    }
    if (inspection.employee_signature) doc.addImage(inspection.employee_signature, "PNG", margin + 98, y, 75, 30);
    y += 31;
    doc.setDrawColor(120);
    doc.line(margin, y, margin + 82, y);
    doc.line(margin + 98, y, pageW - margin, y);
    font("normal", 9, TEXT);
    doc.text(doc.splitTextToSize(party.resident_name, 82)[0], margin, y + 4.5);
    doc.text(doc.splitTextToSize(inspection.employee_name, 82)[0], margin + 98, y + 4.5);
    font("normal", 8, [120, 120, 120]);
    doc.text("Condômino", margin, y + 8.5);
    doc.text(`Funcionário, registrado com login em ${formatDateTime(inspection.finished_at).slice(0, 16)}`, margin + 98, y + 8.5);
    y += 18;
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
      doc.text(title, pageW - margin, bandH / 2 + 1.5, { align: "right" });
    }
    font("normal", 8, [140, 140, 140]);
    doc.text(`${CONDO_NOME} — ${title}`, margin, pageH - 8);
    doc.text(`Página ${i}/${total}`, pageW - margin, pageH - 8, { align: "right" });
  }
  return doc.output("blob");
}
