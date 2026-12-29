import { formatDate, formatDateTime, formatTime } from "./format.js";
import { CONDO_NOME } from "./config.js";

const NAVY = [11, 37, 69];
const GOLD = [182, 141, 64];
const GOLD_LIGHT = [212, 176, 106];
const SUCCESS = [46, 125, 79];

export function loadImageAsBase64(url) {
  return fetch(url).then((r) => r.blob()).then((blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  }));
}

// Gera uma versão do logo pintada numa cor sólida (mantendo a transparência
// original), para usar sobre o fundo escuro do cabeçalho — o logo original é
// cinza claro e ficaria com contraste ruim direto sobre a faixa azul-marinho.
export function recolorLogo(dataUrl, color) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => reject(new Error("Falha ao processar o logo"));
    img.src = dataUrl;
  });
}

// Gera o PDF do relatório de ronda. Reutilizável tanto pelo colaborador
// (fotos vindas do IndexedDB local, ronda em andamento) quanto pelo painel
// do admin (fotos vindas do Supabase Storage, ronda já finalizada) — quem
// chama decide isso através de `getPhoto`.
//
// AREAS: [{ group, areas: [nome,...] }]
// FLAT_AREAS: [{ id, group, name }]
// stateAreas: { [id]: { done, timestamp, obs } }
// meta: { colaborador, equipe, turno?, frequency?, startedAt } — turno só
// vem preenchido em rondas antigas; frequency só em rondas novas de
// equipes com mais de uma periodicidade cadastrada
// getPhoto: async (areaId) => { dataUrl, width, height } | null
// logoUrl: caminho relativo do logo.png a partir de quem chamou
export async function gerarRelatorioPDF({ AREAS, FLAT_AREAS, stateAreas, meta, getPhoto, occurrences = [], logoUrl = "assets/logo.png" }) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageW = 210, pageH = 297, margin = 15, contentW = pageW - margin * 2;

  // Faixa fina reservada no topo das páginas 2 em diante (a capa tem seu
  // próprio cabeçalho grande, desenhado à parte).
  const runningHeaderH = 16;

  function addFooters() {
    const total = doc.internal.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
      doc.setPage(i);
      doc.setFontSize(8);
      doc.setTextColor(140);
      doc.text(CONDO_NOME + " — Relatório de Ronda", margin, pageH - 8);
      doc.text(`Página ${i}/${total}`, pageW - margin, pageH - 8, { align: "right" });
    }
  }
  async function addRunningHeaders() {
    const total = doc.internal.getNumberOfPages();
    if (total < 2) return;

    let whiteLogo = null;
    try {
      whiteLogo = await recolorLogo(await loadImageAsBase64(logoUrl), "#ffffff");
    } catch (e) { whiteLogo = null; }

    for (let i = 2; i <= total; i++) {
      doc.setPage(i);
      doc.setFillColor(...NAVY);
      doc.rect(0, 0, pageW, runningHeaderH, "F");
      doc.setFillColor(...GOLD);
      doc.rect(0, runningHeaderH, pageW, 0.9, "F");

      if (whiteLogo) {
        const logoH = 8.5, logoW = logoH * (1214 / 186);
        doc.addImage(whiteLogo, "PNG", margin, (runningHeaderH - logoH) / 2, logoW, logoH);
      } else {
        doc.setFont(undefined, "bold");
        doc.setFontSize(10.5);
        doc.setTextColor(255, 255, 255);
        doc.text(CONDO_NOME, margin, runningHeaderH / 2 + 3.2);
      }

      doc.setFont(undefined, "normal");
      doc.setFontSize(9);
      doc.setTextColor(...GOLD_LIGHT);
      doc.text("Relatório de Ronda", pageW - margin, runningHeaderH / 2 + 3.2, { align: "right" });
    }
  }

  let y = margin;
  function ensureSpace(h) {
    if (y + h > pageH - 16) {
      doc.addPage();
      y = runningHeaderH + 12; // reserva espaço para a faixa fina desenhada no final
    }
  }

  const done = Object.values(stateAreas).filter((a) => a.done).length;
  const total = FLAT_AREAS.length;
  const pendentesList = FLAT_AREAS.filter((a) => !(stateAreas[a.id] && stateAreas[a.id].done));

  // Na ronda mensal são centenas de itens de "tick": em vez de um quadro por
  // item, eles viram uma tabela (um lugar por linha, um item por coluna).
  const compactTicks = meta.frequency === "Mensal";
  const isCompact = (a) => compactTicks && a.requiresPhoto === false;
  const isDone = (a) => !!(stateAreas[a.id] && stateAreas[a.id].done);

  // As fontes padrão do jsPDF não têm o caractere "✔", então os símbolos são
  // desenhados com linhas. (cx, cy) é o centro do símbolo.
  function drawCheck(cx, cy, s = 1) {
    doc.setDrawColor(...SUCCESS);
    doc.setLineWidth(0.6 * s);
    doc.line(cx - 1.6 * s, cy, cx - 0.4 * s, cy + 1.2 * s);
    doc.line(cx - 0.4 * s, cy + 1.2 * s, cx + 1.8 * s, cy - 1.3 * s);
    doc.setLineWidth(0.2);
  }
  function drawCross(cx, cy) {
    doc.setDrawColor(192, 57, 43);
    doc.setLineWidth(0.6);
    doc.line(cx - 1.2, cy - 1.2, cx + 1.2, cy + 1.2);
    doc.line(cx - 1.2, cy + 1.2, cx + 1.2, cy - 1.2);
    doc.setLineWidth(0.2);
  }

  /* ---------------- CAPA: faixa azul marinho + logo grande ---------------- */
  const bannerH = 18;
  doc.setFillColor(...NAVY);
  doc.rect(0, 0, pageW, bannerH, "F");
  doc.setFillColor(...GOLD);
  doc.rect(0, bannerH, pageW, 1.4, "F");

  y = bannerH + 14;

  try {
    const logoW = 90, logoH = logoW * (186 / 1214);
    doc.addImage(await loadImageAsBase64(logoUrl), "PNG", margin, y, logoW, logoH);
    y += logoH + 10;
  } catch (e) { y += 6; }

  doc.setFont(undefined, "bold");
  doc.setFontSize(20);
  doc.setTextColor(...NAVY);
  doc.text("Relatório de Ronda", margin, y);
  y += 8;

  doc.setFont(undefined, "normal");
  doc.setFontSize(12);
  doc.setTextColor(90);
  doc.text(CONDO_NOME, margin, y);
  y += 10;

  // "Turno" só aparece em rondas antigas (que ainda o têm gravado);
  // "Periodicidade" só aparece em rondas novas de equipes com mais de uma
  // periodicidade cadastrada — nunca as duas juntas, nunca nenhuma nas
  // equipes simples, preservando a informação de relatórios antigos.
  const info = [["Data", formatDate(meta.startedAt)], ["Colaborador", meta.colaborador], ["Equipe", meta.equipe]];
  if (meta.turno) info.push(["Turno", meta.turno]);
  if (meta.frequency) info.push(["Periodicidade", meta.frequency]);
  if (meta.shiftTeam && meta.shiftTeam.length) info.push(["Pessoas no turno", meta.shiftTeam.join(", ")]);
  if (meta.shiftStartedAt) info.push(["Início do turno", `${formatDate(meta.shiftStartedAt)} ${formatTime(meta.shiftStartedAt)}`]);
  if (meta.shiftEndedAt) info.push(["Fim do turno", `${formatDate(meta.shiftEndedAt)} ${formatTime(meta.shiftEndedAt)}`]);
  info.push(
    ["Início da ronda", formatTime(meta.startedAt)],
    ["Áreas vistoriadas", `${done} de ${total}`],
    ["Geração do relatório", formatDateTime(new Date())]
  );
  if (occurrences.length > 0) info.push(["Ocorrências", String(occurrences.length)]);
  doc.setFontSize(12);
  info.forEach(([label, value]) => {
    doc.setFont(undefined, "bold");
    doc.setTextColor(...NAVY);
    doc.text(label + ":", margin, y);
    doc.setFont(undefined, "normal");
    doc.setTextColor(60);
    const lines = doc.splitTextToSize(String(value), contentW - 55);
    doc.text(lines, margin + 55, y);
    y += 9 + (lines.length - 1) * 5;
  });
  y += 3;

  // No formato compacto os ticks pendentes já aparecem marcados na tabela.
  const pendentesListados = pendentesList.filter((a) => !isCompact(a));
  const ticksPendentes = pendentesList.length - pendentesListados.length;

  if (ticksPendentes > 0) {
    ensureSpace(8);
    doc.setFont(undefined, "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(192, 57, 43);
    doc.text(`Itens pendentes (${ticksPendentes}): marcados com X na tabela.`, margin, y);
    y += 7;
  }

  if (pendentesListados.length > 0) {
    ensureSpace(14);
    doc.setFont(undefined, "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(192, 57, 43);
    doc.text(`Áreas pendentes (${pendentesListados.length}):`, margin, y);
    y += 6;
    doc.setFont(undefined, "normal");
    doc.setFontSize(10);
    doc.setTextColor(90);
    const pendText = pendentesListados.map((a) => (compactTicks ? `${a.group} - ${a.name}` : a.name)).join(", ");
    const lines = doc.splitTextToSize(pendText, contentW);
    doc.text(lines, margin, y);
    y += lines.length * 5 + 4;
  }

  y += 4;
  doc.setDrawColor(220);
  doc.line(margin, y, pageW - margin, y);
  y += 10;

  /* ---------------- CORPO: grade contínua de 3 colunas ----------------
     O nome do setor vira uma etiqueta pequena dentro do próprio card (em
     vez de um título separado quebrando a grade) — assim setores com só
     1 área (Academia, Cinema, etc.) não deixam a linha inteira vazia.
     Todos os cards de uma mesma linha reservam a MESMA altura pro bloco
     do nome (baseada no card com mais linhas), pra foto/observação de
     cada um começar sempre na mesma altura, sem sobrepor o vizinho. */
  const cols = 3;
  const colGutter = 6;
  const colW = (contentW - colGutter * (cols - 1)) / cols;
  const photoH = colW * 0.72; // proporção ~4:3, fixa para todas as fotos
  const nameLineH = 4.3;

  // Recorta a foto (modo "cover") num retângulo de proporção fixa, para as
  // miniaturas ficarem todas do mesmo tamanho, sem depender da orientação
  // da foto original (retrato/paisagem).
  function cropToCover(dataUrl, targetRatio) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const srcRatio = img.naturalWidth / img.naturalHeight;
        let sx, sy, sw, sh;
        if (srcRatio > targetRatio) {
          sh = img.naturalHeight; sw = sh * targetRatio;
          sx = (img.naturalWidth - sw) / 2; sy = 0;
        } else {
          sw = img.naturalWidth; sh = sw / targetRatio;
          sx = 0; sy = (img.naturalHeight - sh) / 2;
        }
        const outW = 480;
        const canvas = document.createElement("canvas");
        canvas.width = outW; canvas.height = Math.round(outW / targetRatio);
        canvas.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => reject(new Error("Falha ao processar imagem"));
      img.src = dataUrl;
    });
  }

  async function buildCard(area) {
    const entry = stateAreas[area.id];
    const photo = await getPhoto(area.id);
    const croppedUrl = photo && photo.dataUrl ? await cropToCover(photo.dataUrl, colW / photoH) : null;

    // splitTextToSize mede a largura com a fonte ATUALMENTE ativa no doc —
    // por isso precisa bater exatamente com a fonte usada depois em drawCard,
    // senão a quebra de linha é calculada errada e o texto acaba vazando
    // para a coluna vizinha.
    const obsText = entry.obs && entry.obs.trim() ? entry.obs.trim() : "Sem observações.";
    doc.setFont(undefined, "normal");
    doc.setFontSize(7.6);
    const obsLines = doc.splitTextToSize(obsText, colW);

    doc.setFont(undefined, "bold");
    doc.setFontSize(9.5);
    const nameLines = doc.splitTextToSize(area.name, colW);

    return { area, entry, croppedUrl, obsLines, nameLines };
  }

  function cardHeight(card, maxNameLines) {
    return 4 + maxNameLines * nameLineH + 3.8 + photoH + 3.5 + card.obsLines.length * 3.9 + 5;
  }

  function drawCard(card, x, top, maxNameLines) {
    let cy = top;
    doc.setFont(undefined, "bold");
    doc.setFontSize(7.5);
    doc.setTextColor(...GOLD);
    doc.text(card.area.group.toUpperCase(), x, cy);
    cy += 4;

    doc.setFont(undefined, "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(...NAVY);
    doc.text(card.nameLines, x, cy);
    cy += maxNameLines * nameLineH; // altura reservada igual pra toda a linha

    doc.setFont(undefined, "normal");
    doc.setFontSize(7.3);
    doc.setTextColor(130);
    doc.text(formatDateTime(card.entry.timestamp), x, cy);
    cy += 3.8;

    if (card.croppedUrl) {
      doc.addImage(card.croppedUrl, "JPEG", x, cy, colW, photoH);
    } else if (card.area.requiresPhoto === false) {
      // Sub-lugar do tipo "tick" — não é uma foto faltando, é o esperado.
      doc.setDrawColor(...SUCCESS);
      doc.setFillColor(232, 244, 237);
      doc.roundedRect(x, cy, colW, photoH, 2, 2, "FD");
      drawCheck(x + colW / 2, cy + photoH / 2 - 4, 1.6);
      doc.setTextColor(...SUCCESS);
      doc.setFont(undefined, "normal");
      doc.setFontSize(7.5);
      doc.text("Verificado", x + colW / 2, cy + photoH / 2 + 4, { align: "center" });
    } else {
      doc.setDrawColor(225);
      doc.setFillColor(246, 247, 249);
      doc.roundedRect(x, cy, colW, photoH, 2, 2, "FD");
      doc.setFontSize(7.5);
      doc.setTextColor(160);
      doc.text("Sem foto", x + colW / 2, cy + photoH / 2, { align: "center" });
    }
    cy += photoH + 3.5;

    doc.setFont(undefined, "normal");
    doc.setFontSize(7.6);
    doc.setTextColor(80);
    doc.text(card.obsLines, x, cy);
  }

  /* ------------- FORMATO COMPACTO: observações + tabela de ticks ------------- */
  function sectionTitle(text) {
    doc.setFont(undefined, "bold");
    doc.setFontSize(13);
    doc.setTextColor(...NAVY);
    doc.text(text, margin, y);
    y += 7;
  }

  function drawObservations(areas) {
    const comObs = areas.filter((a) => isDone(a) && stateAreas[a.id].obs && stateAreas[a.id].obs.trim());
    if (comObs.length === 0) return;
    ensureSpace(20);
    sectionTitle(`Observações (${comObs.length})`);
    comObs.forEach((a) => {
      doc.setFont(undefined, "bold");
      doc.setFontSize(9);
      const head = doc.splitTextToSize(`${a.group} - ${a.name}`, contentW);
      doc.setFont(undefined, "normal");
      const body = doc.splitTextToSize(stateAreas[a.id].obs.trim(), contentW);
      ensureSpace(head.length * 4.2 + body.length * 4.2 + 3);
      doc.setFont(undefined, "bold");
      doc.setTextColor(...NAVY);
      doc.text(head, margin, y);
      y += head.length * 4.2;
      doc.setFont(undefined, "normal");
      doc.setTextColor(70);
      body.forEach((line) => {
        ensureSpace(4.2);
        doc.text(line, margin, y);
        y += 4.2;
      });
      y += 2.5;
    });
    y += 4;
  }

  function lastTime(areas) {
    const times = areas.filter(isDone).map((a) => new Date(stateAreas[a.id].timestamp).getTime());
    return times.length ? formatDateTime(new Date(Math.max(...times))) : "-";
  }

  function drawTickTable(columns, rows) {
    const nameW = 44, timeW = 32;
    const cellW = (contentW - nameW - timeW) / columns.length;

    // Legenda: os itens são numerados para as colunas ficarem estreitas.
    doc.setFont(undefined, "normal");
    doc.setFontSize(8.5);
    const legend = doc.splitTextToSize(columns.map((c, i) => `${i + 1}. ${c}`).join("     "), contentW);
    ensureSpace(legend.length * 4.2 + 24);
    doc.setTextColor(70);
    doc.text(legend, margin, y);
    y += legend.length * 4.2 + 2;

    function header() {
      doc.setFillColor(...NAVY);
      doc.rect(margin, y, contentW, 7, "F");
      doc.setFont(undefined, "bold");
      doc.setFontSize(8.5);
      doc.setTextColor(255, 255, 255);
      doc.text("Local", margin + 2, y + 4.8);
      columns.forEach((c, i) => doc.text(String(i + 1), margin + nameW + cellW * (i + 0.5), y + 4.8, { align: "center" }));
      doc.text("Último registro", margin + contentW - 2, y + 4.8, { align: "right" });
      y += 7;
    }
    header();

    rows.forEach((row, r) => {
      doc.setFont(undefined, "normal");
      doc.setFontSize(8);
      const nameLines = doc.splitTextToSize(row.name, nameW - 3);
      const rowH = Math.max(5.6, nameLines.length * 3.5 + 2.2);
      if (y + rowH > pageH - 16) {
        ensureSpace(rowH);
        header();
        doc.setFont(undefined, "normal");
        doc.setFontSize(8);
      }
      if (r % 2 === 1) {
        doc.setFillColor(244, 246, 249);
        doc.rect(margin, y, contentW, rowH, "F");
      }
      doc.setTextColor(40);
      doc.text(nameLines, margin + 2, y + 3.9);
      columns.forEach((c, i) => {
        const area = row.items.get(c);
        const cx = margin + nameW + cellW * (i + 0.5), cy = y + rowH / 2;
        if (!area) {
          doc.setTextColor(160);
          doc.text("-", cx, cy + 1.2, { align: "center" });
          return;
        }
        if (!isDone(area)) { drawCross(cx, cy); return; }
        drawCheck(cx, cy);
        if (stateAreas[area.id].obs && stateAreas[area.id].obs.trim()) {
          doc.setFillColor(...GOLD);
          doc.circle(cx + 3.4, cy - 1.2, 0.8, "F");
        }
      });
      doc.setTextColor(90);
      doc.text(lastTime([...row.items.values()]), margin + contentW - 2, y + 3.9, { align: "right" });
      y += rowH;
      doc.setDrawColor(228);
      doc.line(margin, y, pageW - margin, y);
    });
    y += 8;
  }

  function drawCompactTicks() {
    const tickAreas = FLAT_AREAS.filter(isCompact);
    if (tickAreas.length === 0) return;

    const places = [];
    const byName = new Map();
    for (const a of tickAreas) {
      if (!byName.has(a.group)) {
        const place = { name: a.group, items: new Map() };
        byName.set(a.group, place);
        places.push(place);
      }
      byName.get(a.group).items.set(a.name, a);
    }

    // Lugares com os mesmos itens (ou parte deles) dividem a mesma tabela.
    const tables = [];
    [...places].sort((a, b) => b.items.size - a.items.size).forEach((place) => {
      const names = [...place.items.keys()];
      let table = tables.find((t) => names.every((n) => t.columns.includes(n)));
      if (!table) tables.push((table = { columns: names }));
      place.table = table;
    });

    drawObservations(tickAreas);
    ensureSpace(30);
    sectionTitle("Itens verificados");
    doc.setFont(undefined, "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(110);
    drawCheck(margin + 2, y - 1);
    doc.text("verificado", margin + 6, y);
    drawCross(margin + 30, y - 1);
    doc.text("pendente", margin + 33, y);
    doc.text("-  sem registro", margin + 55, y);
    doc.setFillColor(...GOLD);
    doc.circle(margin + 86, y - 1, 0.8, "F");
    doc.text("tem observação", margin + 89, y);
    y += 7;

    // Poucos lugares (ou itens demais para colunas) ficam melhor em lista.
    const listados = [];
    tables.forEach((t) => {
      const rows = places.filter((p) => p.table === t);
      if (rows.length >= 3 && t.columns.length <= 12) drawTickTable(t.columns, rows);
      else listados.push(...rows);
    });

    listados.forEach((place) => {
      ensureSpace(12);
      doc.setFont(undefined, "bold");
      doc.setFontSize(9);
      doc.setTextColor(...NAVY);
      doc.text(place.name, margin, y);
      y += 5;
      for (const [name, area] of place.items) {
        doc.setFont(undefined, "normal");
        doc.setFontSize(8.5);
        const suffix = isDone(area) ? ` (${formatDateTime(stateAreas[area.id].timestamp)})` : "";
        const lines = doc.splitTextToSize(name + suffix, contentW - 8);
        ensureSpace(lines.length * 4 + 1);
        if (isDone(area)) drawCheck(margin + 2, y - 1);
        else drawCross(margin + 2, y - 1);
        doc.setTextColor(60);
        doc.text(lines, margin + 7, y);
        y += lines.length * 4 + 1;
      }
      y += 3;
    });
  }

  // Ocorrências vêm logo depois da capa, por serem o que precisa de ação.
  async function drawOccurrences() {
    if (occurrences.length === 0) return;
    ensureSpace(30);
    sectionTitle(`Ocorrências (${occurrences.length})`);
    for (const o of occurrences) {
      let img = null;
      if (o.photo && o.photo.dataUrl) {
        img = await new Promise((resolve) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => resolve(null);
          el.src = o.photo.dataUrl;
        });
      }
      // Mantém a proporção original da foto, limitada a 80 x 65 mm.
      const scale = img ? Math.min(80 / img.naturalWidth, 65 / img.naturalHeight) : 0;
      const imgW = img ? img.naturalWidth * scale : 0;
      const imgH = img ? img.naturalHeight * scale : 0;

      doc.setFont(undefined, "normal");
      doc.setFontSize(9.5);
      const lines = doc.splitTextToSize(o.description, contentW);
      ensureSpace(Math.min(10 + lines.length * 4.4 + imgH, 150));

      doc.setFont(undefined, "bold");
      doc.setFontSize(10);
      doc.setTextColor(192, 57, 43);
      doc.text(`${o.placeName}  •  ${formatDateTime(o.timestamp)}`, margin, y);
      y += 5;
      doc.setFont(undefined, "normal");
      doc.setFontSize(9.5);
      doc.setTextColor(50);
      lines.forEach((line) => {
        ensureSpace(4.4);
        doc.text(line, margin, y);
        y += 4.4;
      });
      if (img) {
        ensureSpace(imgH + 3);
        doc.addImage(o.photo.dataUrl, "JPEG", margin, y, imgW, imgH);
        y += imgH + 3;
      }
      y += 5;
    }
    y += 2;
  }

  await drawOccurrences();
  drawCompactTicks();

  const todasAreas = FLAT_AREAS.filter((a) => isDone(a) && !isCompact(a));
  if (compactTicks && todasAreas.length > 0) {
    ensureSpace(80);
    sectionTitle("Itens com foto");
  }
  for (let i = 0; i < todasAreas.length; i += cols) {
    const rowAreas = todasAreas.slice(i, i + cols);
    const rowCards = [];
    for (const a of rowAreas) rowCards.push(await buildCard(a));

    const maxNameLines = Math.max(...rowCards.map((c) => c.nameLines.length));
    const rowH = Math.max(...rowCards.map((c) => cardHeight(c, maxNameLines)));

    ensureSpace(rowH + 5);

    rowCards.forEach((card, idx) => drawCard(card, margin + idx * (colW + colGutter), y, maxNameLines));

    y += rowH + 6;
    doc.setDrawColor(238);
    doc.line(margin, y - 3, pageW - margin, y - 3);
  }

  addFooters();
  await addRunningHeaders();
  return doc.output("blob");
}
