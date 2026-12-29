// Listas e rótulos do livro de ocorrências da portaria, usados pela tela do
// porteiro, pelo painel do administrador e pelo PDF.
// As chaves são os valores gravados no banco (shift_reports.shift).
export const TURNOS = {
  diurno: "06:00 às 18:00",
  noturno: "18:00 às 06:00",
  intermediario: "13:00 às 21:24"
};
export const GRAVIDADES = { baixa: "Baixa", media: "Média", alta: "Alta" };
export const SITUACOES = { pendente: "Pendente", resolvido: "Resolvido" };

export const TIPOS = [
  "Barulho / perturbação",
  "Segurança / pessoa suspeita",
  "Vazamento / infiltração",
  "Falha de equipamento (elevador, portão, interfone)",
  "Falta de energia ou água",
  "Dano ao patrimônio",
  "Acidente / emergência médica",
  "Veículo / garagem",
  "Visitante / prestador de serviço",
  "Encomenda / entrega",
  "Animal",
  "Descumprimento do regimento",
  "Outro"
];

export const VINCULOS = ["Morador", "Visitante", "Prestador de serviço", "Funcionário", "Outro"];

export function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function personLabel(p) {
  const extra = [p.kind, p.unit].filter(Boolean).join(", ");
  return extra ? `${p.name} (${extra})` : p.name;
}

export function countLabel(n) {
  return n === 0 ? "sem ocorrências" : `${n} ocorrência${n > 1 ? "s" : ""}`;
}

// Miolo de uma ocorrência já registrada (mesma aparência no app e no admin).
export function occurrenceBodyHtml(o) {
  const line = (label, value) => (value ? `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>` : "");
  return `
    <div class="occ-tags">
      <span class="occ-tag sev-${o.severity}">Gravidade ${GRAVIDADES[o.severity].toLowerCase()}</span>
      <span class="occ-tag st-${o.status}">${SITUACOES[o.status]}</span>
    </div>
    ${line("Local", o.location)}
    <p>${escapeHtml(o.description)}</p>
    ${line("Envolvidos", (o.people || []).map(personLabel).join("; "))}
    ${line("Providência", o.action_taken)}
    ${line("Avisado", o.notified)}`;
}
