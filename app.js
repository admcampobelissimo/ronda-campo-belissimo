import { supabase } from "./supabase-client.js";
import { login, logout, getSessionProfile } from "./auth.js";
import { fetchTeam, fetchTeamPlaces, buildAreas, distinctFrequencies } from "./areas-repo.js";
import { savePhoto, getPhoto, clearPhotos, enqueueUpload, removeUploadJob, updateQueuedObservation, clearSentUploads, getPendingUploads } from "./db.js";
import { drainQueue, waitForDrain, initUploadQueueAutoSync } from "./upload-queue.js";
import { gerarRelatorioPDF } from "./pdf-report.js";
import { startPortaria, stopPortaria, portariaPendingCount } from "./portaria.js";
import { formatDateTime, formatDate, formatTime, pad } from "./format.js";
import { CONDO_NOME } from "./config.js";

const STATE_KEY = "rondaCB_state_v1";
const MODE_KEY = "rondaCB_modo"; // aba em uso (equipes que fazem ronda e portaria)
const FREQ_LABELS = { diaria: "Diária", semanal: "Semanal", mensal: "Mensal" };

/* ---------------------------------------------------------
   ESTADO (localStorage - metadados da ronda em andamento)
--------------------------------------------------------- */
function loadState() {
  try { return JSON.parse(localStorage.getItem(STATE_KEY)) || null; } catch (e) { return null; }
}
function saveState(s) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(s));
  } catch (e) {
    console.error("Falha ao salvar estado local:", e);
    showToast("Aviso: armazenamento do dispositivo está cheio. Gere o relatório logo.");
  }
}
function clearState() { localStorage.removeItem(STATE_KEY); }

let state = loadState();
let profile = null;   // { id, username, full_name, role, team_id, active }
let team = null;      // { id, name }
let AREAS = [];
let FLAT_AREAS = [];
let rawPlaces = [];        // lugares brutos da equipe (com frequency), pra filtrar sem nova busca
let needsFrequency = false; // true quando a equipe tem mais de uma periodicidade cadastrada

/* ---------------------------------------------------------
   ELEMENTOS DA UI
--------------------------------------------------------- */
const screenLogin = document.getElementById("screen-login");
const screenSetup = document.getElementById("screen-setup");
const screenChecklist = document.getElementById("screen-checklist");
const screenSummary = document.getElementById("screen-summary");
const screenPortaria = document.getElementById("screen-portaria");
const modeTabs = document.getElementById("modeTabs");
const checklistFooter = document.getElementById("checklistFooter");

const inputUsuario = document.getElementById("inputUsuario");
const inputSenha = document.getElementById("inputSenha");
const btnLogin = document.getElementById("btnLogin");
const loginError = document.getElementById("loginError");

const setupWelcome = document.getElementById("setupWelcome");
const periodicidadeWrap = document.getElementById("periodicidadeWrap");
const selectPeriodicidade = document.getElementById("selectPeriodicidade");
const turnoPessoas = document.getElementById("turnoPessoas");
const btnAddPessoa = document.getElementById("btnAddPessoa");
const inputInicioTurno = document.getElementById("inputInicioTurno");
const inputFimTurno = document.getElementById("inputFimTurno");
const btnIniciar = document.getElementById("btnIniciar");
const resumeNote = document.getElementById("resumeNote");

const groupsContainer = document.getElementById("groupsContainer");
const progressFill = document.getElementById("progressFill");
const progressLabel = document.getElementById("progressLabel");
const btnGerarRelatorio = document.getElementById("btnGerarRelatorio");
const btnVoltar = document.getElementById("btnVoltar");

const headerInfo = document.getElementById("headerInfo");
const headerColaborador = document.getElementById("headerColaborador");
const headerMeta = document.getElementById("headerMeta");
const btnLogout = document.getElementById("btnLogout");

const summaryText = document.getElementById("summaryText");
const btnShare = document.getElementById("btnShare");
const btnDownload = document.getElementById("btnDownload");
const btnNovaRonda = document.getElementById("btnNovaRonda");

const cameraInput = document.getElementById("cameraInput");
const toastEl = document.getElementById("toast");
const loadingOverlay = document.getElementById("loadingOverlay");
const loadingText = document.getElementById("loadingText");

let activeAreaId = null;
let lastPdfBlob = null;
// Ocorrências sendo escritas (ainda não salvas), por nome do lugar.
const occDrafts = new Map(); // lugar -> { text, photo }
let occPhotoPlace = null;    // índice do lugar que está esperando a foto da ocorrência

function showToast(msg, ms = 2600) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => (toastEl.hidden = true), ms);
}
function setLoading(on, text) {
  loadingOverlay.hidden = !on;
  if (text) loadingText.textContent = text;
}
let doesBoth = false;          // a equipe faz ronda e livro de ocorrências?
let lastRondaScreen = "setup"; // tela da ronda para onde a aba volta

function showScreen(name) {
  if (name !== "login" && name !== "portaria") lastRondaScreen = name;
  modeTabs.hidden = !doesBoth || name === "login";
  modeTabs.querySelectorAll("[data-mode]").forEach((tab) => {
    tab.classList.toggle("active", (tab.dataset.mode === "portaria") === (name === "portaria"));
  });
  screenLogin.hidden = name !== "login";
  screenSetup.hidden = name !== "setup";
  screenChecklist.hidden = name !== "checklist";
  screenSummary.hidden = name !== "summary";
  screenPortaria.hidden = name !== "portaria";
  checklistFooter.hidden = name !== "checklist";
  headerInfo.hidden = name === "login";
  window.scrollTo(0, 0);
}

modeTabs.addEventListener("click", (e) => {
  const tab = e.target.closest("[data-mode]");
  if (!tab) return;
  localStorage.setItem(MODE_KEY, tab.dataset.mode);
  showScreen(tab.dataset.mode === "portaria" ? "portaria" : lastRondaScreen);
});

/* ---------------------------------------------------------
   TELA 0 - LOGIN
--------------------------------------------------------- */
btnLogin.addEventListener("click", async () => {
  const username = inputUsuario.value.trim();
  const password = inputSenha.value;
  loginError.hidden = true;
  if (!username || !password) {
    loginError.textContent = "Informe usuário e senha.";
    loginError.hidden = false;
    return;
  }
  setLoading(true, "Entrando...");
  try {
    profile = await login(username, password);
    inputSenha.value = "";
    await afterLogin();
  } catch (err) {
    loginError.textContent = err.message || "Não foi possível entrar.";
    loginError.hidden = false;
  } finally {
    setLoading(false);
  }
});

btnLogout.addEventListener("click", async () => {
  if (portariaPendingCount() && !confirm("Ainda há registros que não foram enviados. Eles ficam salvos neste aparelho e só serão enviados quando você entrar de novo. Sair mesmo assim?")) return;
  stopPortaria();
  await logout();
  localStorage.removeItem(MODE_KEY);
  profile = null; team = null; state = null;
  showScreen("login");
});

async function afterLogin() {
  if (profile.role === "admin") {
    window.location.href = "admin/admin.html";
    return;
  }
  setLoading(true, "Carregando checklist da equipe...");
  try {
    team = await fetchTeam(profile.team_id);
    rawPlaces = await fetchTeamPlaces(profile.team_id);
    needsFrequency = distinctFrequencies(rawPlaces).length > 1;

    updateHeader();

    // O tipo da equipe define se ela faz a ronda, o livro de ocorrências ou os dois.
    doesBoth = team.report_type === "ambos";
    if (doesBoth || team.report_type === "ocorrencias") {
      await startPortaria({ profile, team, places: rawPlaces.map((p) => p.name), processPhoto, showToast, setLoading });
    }
    if (team.report_type === "ocorrencias") {
      showScreen("portaria");
      return;
    }

    initUploadQueueAutoSync();

    const existing = loadState();
    let canResume = false;
    if (existing && existing.employeeId === profile.id && existing.rondaId) {
      canResume = true; // otimista — só desmentido se o servidor confirmar que não deve retomar
      try {
        const { data: rondaCheck, error: checkError } = await supabase
          .from("rondas")
          .select("finished_at")
          .eq("id", existing.rondaId)
          .maybeSingle();
        if (checkError) throw checkError;
        // Sem essa checagem, uma ronda já finalizada (relatório já gerado,
        // em qualquer aparelho) ou excluída pelo admin continuava editável
        // pra sempre no aparelho que ficou com o estado local salvo.
        if (!rondaCheck || rondaCheck.finished_at) canResume = false;
      } catch (err) {
        console.error("Não foi possível confirmar o status da ronda salva localmente (seguindo com o que está salvo):", err);
        // mantém canResume = true — não descarta trabalho local por causa de falha de rede
      }
    }

    if (canResume) {
      state = existing;
      const built = buildAreas(rawPlaces, state.frequency || null);
      AREAS = built.AREAS;
      FLAT_AREAS = built.FLAT_AREAS;
      initSetupScreen();
      renderChecklist();
      showScreen("checklist");
    } else {
      if (existing) clearState();
      state = null;
      if (!needsFrequency) {
        const built = buildAreas(rawPlaces, null);
        AREAS = built.AREAS;
        FLAT_AREAS = built.FLAT_AREAS;
      } else {
        AREAS = [];
        FLAT_AREAS = [];
      }
      initSetupScreen();
      showScreen("setup");
    }
    // Volta para a aba em uso: o Android pode recarregar a página ao abrir
    // a câmera no meio de uma ocorrência.
    if (doesBoth && localStorage.getItem(MODE_KEY) === "portaria") showScreen("portaria");
  } catch (err) {
    console.error(err);
    showToast("Não foi possível carregar as áreas da sua equipe.");
  } finally {
    setLoading(false);
  }
}

function updateHeader() {
  headerColaborador.textContent = profile.full_name;
  headerMeta.textContent = `${team ? team.name : ""}`;
}

/* ---------------------------------------------------------
   TELA 1 - INÍCIO DA RONDA
--------------------------------------------------------- */
function pessoaRowHtml(name) {
  return `
    <div class="turno-pessoa">
      <input type="text" aria-label="Nome de quem está no turno" placeholder="Nome completo" value="${escapeHtml(name)}">
      <button type="button" class="occ-remove">Remover</button>
    </div>`;
}
btnAddPessoa.addEventListener("click", () => {
  turnoPessoas.insertAdjacentHTML("beforeend", pessoaRowHtml(""));
  turnoPessoas.lastElementChild.querySelector("input").focus();
});
turnoPessoas.addEventListener("click", (e) => {
  if (e.target.closest(".occ-remove")) e.target.closest(".turno-pessoa").remove();
});

// O colaborador informa só a hora; a data é deduzida para turnos que passam
// da meia-noite. Início: o horário mais próximo de agora, aceitando até 2h à
// frente (ronda começada pouco antes do turno).
function resolveShiftStart(time, now = new Date()) {
  const [h, m] = time.split(":").map(Number);
  const d = new Date(now);
  d.setHours(h, m, 0, 0);
  const aheadHours = (d - now) / 3600000;
  if (aheadHours > 2) d.setDate(d.getDate() - 1);
  else if (aheadHours <= -22) d.setDate(d.getDate() + 1);
  return d;
}
// Fim: a primeira vez que esse horário acontece depois do início.
function resolveShiftEnd(time, startedAt) {
  const [h, m] = time.split(":").map(Number);
  const start = new Date(startedAt);
  const d = new Date(start);
  d.setHours(h, m, 0, 0);
  if (d <= start) d.setDate(d.getDate() + 1);
  return d;
}

// Lê e valida os dados do turno na tela inicial; null se faltar algo.
function readShiftForm() {
  const inputs = [...turnoPessoas.querySelectorAll("input")];
  const names = inputs.map((i) => i.value.trim()).filter(Boolean);
  if (names.length === 0) {
    showToast("Informe o nome de todos que estão no turno.");
    if (inputs[0]) inputs[0].focus();
    return null;
  }
  if (!inputInicioTurno.value) {
    showToast("Informe o horário em que o turno começou.");
    inputInicioTurno.focus();
    return null;
  }
  // Retomando sem mudar a hora: mantém a data já deduzida no início.
  const unchanged = state && state.shiftStartedAt && formatTime(state.shiftStartedAt) === inputInicioTurno.value;
  return {
    shiftTeam: names,
    shiftStartedAt: unchanged
      ? state.shiftStartedAt
      : resolveShiftStart(inputInicioTurno.value, state ? new Date(state.startedAt) : new Date()).toISOString()
  };
}

function initSetupScreen() {
  const names = state && state.shiftTeam ? state.shiftTeam : [profile.full_name];
  turnoPessoas.innerHTML = names.map(pessoaRowHtml).join("");
  inputInicioTurno.value = state && state.shiftStartedAt ? formatTime(state.shiftStartedAt) : "";
  periodicidadeWrap.hidden = !needsFrequency;
  setupWelcome.textContent = needsFrequency
    ? `${profile.full_name} • ${team ? team.name : ""} — selecione a periodicidade para iniciar.`
    : `${profile.full_name} • ${team ? team.name : ""} — toque em iniciar para começar a vistoria.`;
  if (state && state.rondaId) {
    if (needsFrequency) selectPeriodicidade.value = state.frequency || "";
    const doneCount = Object.values(state.areas).filter((a) => a.done).length;
    resumeNote.hidden = false;
    resumeNote.textContent = `Você tem uma ronda em andamento iniciada às ${formatTime(state.startedAt)} (${doneCount}/${FLAT_AREAS.length} concluídas). Ao continuar, ela será retomada.`;
    btnIniciar.textContent = "Continuar Ronda";
  } else {
    resumeNote.hidden = true;
    btnIniciar.textContent = "Iniciar Ronda";
  }
}

btnIniciar.addEventListener("click", async () => {
  const shift = readShiftForm();
  if (!shift) return;

  if (state && state.rondaId) {
    // O servidor recebe estes dados junto com o encerramento da ronda.
    Object.assign(state, shift);
    saveState(state);
    renderChecklist();
    showScreen("checklist");
    return;
  }

  const frequency = needsFrequency ? selectPeriodicidade.value : null;
  if (needsFrequency && !frequency) { showToast("Selecione a periodicidade."); selectPeriodicidade.focus(); return; }

  setLoading(true, "Iniciando ronda...");
  try {
    if (needsFrequency) {
      const built = buildAreas(rawPlaces, frequency);
      AREAS = built.AREAS;
      FLAT_AREAS = built.FLAT_AREAS;
    }

    const startedAt = new Date().toISOString();
    const { data, error } = await supabase
      .from("rondas")
      .insert({
        employee_id: profile.id, team_id: profile.team_id, frequency, started_at: startedAt,
        shift_team: shift.shiftTeam, shift_started_at: shift.shiftStartedAt
      })
      .select()
      .single();
    if (error) throw error;

    occDrafts.clear();
    state = {
      occurrences: [],
      rondaId: data.id,
      employeeId: profile.id,
      teamId: profile.team_id,
      colaborador: profile.full_name,
      equipe: team ? team.name : "",
      frequency,
      startedAt,
      ...shift,
      shiftEndTime: "",
      areas: {}
    };
    saveState(state);
    renderChecklist();
    showScreen("checklist");
  } catch (err) {
    console.error(err);
    showToast("Não foi possível iniciar a ronda. Verifique sua internet e tente de novo.");
  } finally {
    setLoading(false);
  }
});

/* ---------------------------------------------------------
   TELA 2 - CHECKLIST
--------------------------------------------------------- */
function areaCardHtml(area) {
  const entry = state.areas[area.id];
  const done = !!(entry && entry.done);
  const requiresPhoto = area.requiresPhoto !== false;

  const actionBtn = requiresPhoto
    ? `<button type="button" class="btn-camera" data-action="foto" aria-label="Tirar foto de ${area.name}">${done ? "🔄" : "📷"}</button>`
    : `<button type="button" class="btn-tick" data-action="tick" aria-label="${done ? "Desmarcar verificação de" : "Confirmar verificação de"} ${area.name}">${done ? "✔" : ""}</button>`;

  const mediaBlock = requiresPhoto
    ? `<div class="area-photo-wrap" ${done ? "" : "hidden"}>
        <img class="area-photo" src="${done ? entry.thumb || "" : ""}" alt="Foto ${area.name}">
        <span class="area-timestamp">${done ? formatDateTime(entry.timestamp) : ""}</span>
      </div>`
    : `<div class="area-tick-wrap" ${done ? "" : "hidden"}>
        <span class="area-tick-badge">✔ Verificado</span>
        <span class="area-tick-time">${done && entry ? formatDateTime(entry.timestamp) : ""}</span>
      </div>`;

  return `
    <div class="area-card ${done ? "done" : ""}" data-id="${area.id}">
      <div class="area-row">
        <div class="area-info">
          <span class="area-status-dot"></span>
          <span class="area-name">${area.name}</span>
        </div>
        ${actionBtn}
      </div>
      ${mediaBlock}
      <textarea class="area-obs" placeholder="Observação (opcional): ex. piso sujo, móvel danificado, espelho quebrado...">${entry && entry.obs ? entry.obs : ""}</textarea>
    </div>`;
}

inputFimTurno.addEventListener("input", () => {
  if (!state) return;
  state.shiftEndTime = inputFimTurno.value;
  saveState(state);
});

function renderChecklist() {
  inputFimTurno.value = state.shiftEndTime || "";
  groupsContainer.innerHTML = AREAS.map((g, gi) => {
    const groupAreas = FLAT_AREAS.filter((a) => a.group === g.group);
    const doneInGroup = groupAreas.filter((a) => state.areas[a.id] && state.areas[a.id].done).length;
    return `
      <details class="group" ${gi === 0 ? "open" : ""} data-group="${g.group}">
        <summary>
          ${g.group}
          <span class="group-occ" data-group-occ="${gi}">${occBadge(g.group)}</span>
          <span class="group-count" data-group-count="${g.group}">${doneInGroup}/${groupAreas.length}</span>
        </summary>
        <div class="group-areas">
          ${groupAreas.map(areaCardHtml).join("")}
          <div class="occ-block" data-occ="${gi}">${occBlockHtml(gi)}</div>
        </div>
      </details>`;
  }).join("");
  updateProgress();
}

function updateProgress() {
  const total = FLAT_AREAS.length;
  const done = Object.values(state.areas).filter((a) => a.done).length;
  progressFill.style.width = `${(done / total) * 100}%`;
  progressLabel.textContent = `${done}/${total} concluídas`;
}

function updateGroupCount(groupName) {
  const groupAreas = FLAT_AREAS.filter((a) => a.group === groupName);
  const done = groupAreas.filter((a) => state.areas[a.id] && state.areas[a.id].done).length;
  const el = groupsContainer.querySelector(`[data-group-count="${CSS.escape(groupName)}"]`);
  if (el) el.textContent = `${done}/${groupAreas.length}`;
}

groupsContainer.addEventListener("click", (e) => {
  const occBtn = e.target.closest('[data-action^="occ-"]');
  if (occBtn) {
    handleOccClick(occBtn);
    return;
  }

  const fotoBtn = e.target.closest('[data-action="foto"]');
  if (fotoBtn) {
    const card = fotoBtn.closest(".area-card");
    occPhotoPlace = null;
    activeAreaId = card.dataset.id;
    cameraInput.value = "";
    cameraInput.click();
    return;
  }

  const tickBtn = e.target.closest('[data-action="tick"]');
  if (tickBtn) {
    const card = tickBtn.closest(".area-card");
    const id = card.dataset.id;
    const area = FLAT_AREAS.find((a) => a.id === id);
    if (!area) return;
    const entry = state.areas[id];
    if (entry && entry.done) unmarkTick(area);
    else markTickDone(area);
  }
});

// Salva localmente a cada tecla; sincroniza com o Supabase quando o campo perde o foco.
groupsContainer.addEventListener("input", (e) => {
  if (!e.target.classList.contains("area-obs")) return;
  const card = e.target.closest(".area-card");
  const id = card.dataset.id;
  if (!state.areas[id]) state.areas[id] = { done: false, timestamp: null, obs: "" };
  state.areas[id].obs = e.target.value;
  saveState(state);
});

groupsContainer.addEventListener(
  "change",
  (e) => {
    if (!e.target.classList.contains("area-obs")) return;
    const card = e.target.closest(".area-card");
    syncObservation(card.dataset.id);
  },
  true
);

async function syncObservation(areaId) {
  const entry = state.areas[areaId];
  if (!entry) return;
  await updateQueuedObservation(state.rondaId, areaId, entry.obs || "");
  try {
    await supabase.from("ronda_items").upsert(
      { ronda_id: state.rondaId, sub_place_id: areaId, observation: entry.obs || null },
      { onConflict: "ronda_id,sub_place_id" }
    );
  } catch (err) {
    console.error("Falha ao sincronizar observação (será reenviada com a foto):", err);
  }
}

btnVoltar.addEventListener("click", () => {
  showScreen("setup");
  initSetupScreen();
});

/* ---------------------------------------------------------
   CAPTURA DE FOTO + CARIMBO DE DATA/HORA
--------------------------------------------------------- */
cameraInput.addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (file && occPhotoPlace !== null) {
    await attachOccPhoto(file);
    return;
  }
  if (!file || !activeAreaId) return;
  const area = FLAT_AREAS.find((a) => a.id === activeAreaId);

  setLoading(true, "Processando foto...");
  try {
    const now = new Date();
    const processed = await processPhoto(file, now, area.name);
    await savePhoto(area.id, processed);

    if (!state.areas[area.id]) state.areas[area.id] = { done: false, timestamp: null, obs: "" };
    state.areas[area.id].done = true;
    state.areas[area.id].timestamp = now.toISOString();
    state.areas[area.id].thumb = processed.thumb;
    saveState(state);

    await enqueueUpload({
      teamId: state.teamId,
      employeeId: state.employeeId,
      rondaId: state.rondaId,
      subPlaceId: area.id,
      dataUrl: processed.dataUrl,
      observation: state.areas[area.id].obs || null,
      capturedAt: now.toISOString()
    });
    drainQueue(); // dispara em segundo plano, não bloqueia a UI

    refreshAreaCard(area.id);
    updateGroupCount(area.group);
    updateProgress();
    showToast(`Foto registrada: ${area.name}`);
  } catch (err) {
    console.error(err);
    showToast("Não foi possível processar a foto. Tente novamente.");
  } finally {
    setLoading(false);
    activeAreaId = null;
  }
});

function refreshAreaCard(id) {
  const card = groupsContainer.querySelector(`.area-card[data-id="${CSS.escape(id)}"]`);
  if (!card) return;
  const area = FLAT_AREAS.find((a) => a.id === id);
  card.outerHTML = areaCardHtml(area);
}

/* ---------------------------------------------------------
   CONFIRMAÇÃO POR "TICK" (sub-lugares que não exigem foto)
--------------------------------------------------------- */
async function markTickDone(area) {
  const now = new Date();
  if (!state.areas[area.id]) state.areas[area.id] = { done: false, timestamp: null, obs: "" };
  state.areas[area.id].done = true;
  state.areas[area.id].timestamp = now.toISOString();
  saveState(state);

  const jobId = await enqueueUpload({
    kind: "tick",
    teamId: state.teamId,
    employeeId: state.employeeId,
    rondaId: state.rondaId,
    subPlaceId: area.id,
    observation: state.areas[area.id].obs || null,
    capturedAt: now.toISOString()
  });
  state.areas[area.id].queueJobId = jobId;
  saveState(state);
  drainQueue(); // dispara em segundo plano, não bloqueia a UI

  refreshAreaCard(area.id);
  updateGroupCount(area.group);
  updateProgress();
  showToast(`Confirmado: ${area.name}`);
}

// "Concluído" pra qualquer leitor dos dados (histórico do admin, PDF) é
// definido só pela linha existir em ronda_items — então desmarcar precisa
// necessariamente apagá-la no servidor, não só mudar um status local.
// Cancela o job da fila (se ainda não foi enviado) e apaga a linha de
// qualquer forma, cobrindo tanto "ainda não sincronizou" quanto "já
// sincronizou" sem precisar diferenciar os dois casos.
async function unmarkTick(area) {
  const entry = state.areas[area.id];
  if (!entry) return;
  const jobId = entry.queueJobId;

  setLoading(true, "Desfazendo confirmação...");
  try {
    await waitForDrain(); // evita que um envio em voo confirme o item de volta logo depois do delete
    if (jobId != null) await removeUploadJob(jobId);
    try {
      await supabase.from("ronda_items").delete().eq("ronda_id", state.rondaId).eq("sub_place_id", area.id);
    } catch (err) {
      console.error("Falha ao desfazer confirmação no servidor:", err);
      showToast("Sem internet: desfeito aqui, mas pode levar um tempo pra refletir no histórico do admin.");
    }
  } finally {
    state.areas[area.id].done = false;
    state.areas[area.id].timestamp = null;
    delete state.areas[area.id].queueJobId;
    saveState(state);
    refreshAreaCard(area.id);
    updateGroupCount(area.group);
    updateProgress();
    setLoading(false);
  }
}

/* ---------------------------------------------------------
   OCORRÊNCIAS (texto + foto opcional, em qualquer lugar)
--------------------------------------------------------- */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function occurrencesOf(placeName) {
  return (state.occurrences || []).filter((o) => o.placeName === placeName);
}

function occBadge(placeName) {
  const n = occurrencesOf(placeName).length;
  return n ? `⚠ ${n}` : "";
}

function occBlockHtml(gi) {
  const placeName = AREAS[gi].group;
  const saved = occurrencesOf(placeName).map((o) => `
    <div class="occ-item">
      <div class="occ-item-head">
        <span>⚠ Ocorrência • ${formatDateTime(o.timestamp)}</span>
        <button type="button" class="occ-remove" data-action="occ-remove" data-occ-id="${o.id}">Excluir</button>
      </div>
      <p>${escapeHtml(o.description)}</p>
      ${o.thumb ? `<img src="${o.thumb}" alt="Foto da ocorrência">` : ""}
    </div>`).join("");

  const draft = occDrafts.get(placeName);
  const form = draft
    ? `<div class="occ-form">
        <textarea class="occ-text" placeholder="Descreva o que aconteceu...">${escapeHtml(draft.text)}</textarea>
        ${draft.photo ? `<img src="${draft.photo.thumb}" alt="Foto da ocorrência">` : ""}
        <button type="button" class="btn btn-secondary" data-action="occ-photo">📷 ${draft.photo ? "Trocar foto" : "Adicionar foto (opcional)"}</button>
        <button type="button" class="btn btn-primary" data-action="occ-save">Salvar ocorrência</button>
        <button type="button" class="occ-remove" data-action="occ-cancel">Cancelar</button>
      </div>`
    : `<button type="button" class="btn-occ" data-action="occ-open">⚠ Relatar ocorrência</button>`;

  return saved + form;
}

function refreshOccBlock(gi) {
  const block = groupsContainer.querySelector(`.occ-block[data-occ="${gi}"]`);
  if (block) block.innerHTML = occBlockHtml(gi);
  const badge = groupsContainer.querySelector(`[data-group-occ="${gi}"]`);
  if (badge) badge.textContent = occBadge(AREAS[gi].group);
}

function handleOccClick(btn) {
  const gi = Number(btn.closest(".occ-block").dataset.occ);
  const placeName = AREAS[gi].group;
  const action = btn.dataset.action;

  if (action === "occ-open") {
    occDrafts.set(placeName, { text: "", photo: null });
    refreshOccBlock(gi);
  } else if (action === "occ-cancel") {
    occDrafts.delete(placeName);
    refreshOccBlock(gi);
  } else if (action === "occ-photo") {
    activeAreaId = null;
    occPhotoPlace = gi;
    cameraInput.value = "";
    cameraInput.click();
  } else if (action === "occ-save") {
    saveOccurrence(gi);
  } else if (action === "occ-remove") {
    removeOccurrence(gi, btn.dataset.occId);
  }
}

async function attachOccPhoto(file) {
  const gi = occPhotoPlace;
  occPhotoPlace = null;
  const draft = AREAS[gi] && occDrafts.get(AREAS[gi].group);
  if (!draft) return;
  setLoading(true, "Processando foto...");
  try {
    draft.photo = await processPhoto(file, new Date(), `Ocorrência - ${AREAS[gi].group}`);
    refreshOccBlock(gi);
  } catch (err) {
    console.error(err);
    showToast("Não foi possível processar a foto. Tente novamente.");
  } finally {
    setLoading(false);
  }
}

async function saveOccurrence(gi) {
  const placeName = AREAS[gi].group;
  const draft = occDrafts.get(placeName);
  const description = draft ? draft.text.trim() : "";
  if (!description) { showToast("Descreva a ocorrência antes de salvar."); return; }
  occDrafts.delete(placeName); // evita salvar duas vezes com um toque duplo

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    if (draft.photo) await savePhoto(`occ-${id}`, draft.photo);
    const queueJobId = await enqueueUpload({
      kind: "occurrence",
      occurrenceId: id,
      teamId: state.teamId,
      employeeId: state.employeeId,
      rondaId: state.rondaId,
      placeName,
      description,
      dataUrl: draft.photo ? draft.photo.dataUrl : null,
      capturedAt: now
    });
    if (!state.occurrences) state.occurrences = [];
    state.occurrences.push({
      id, placeName, description, timestamp: now, queueJobId,
      hasPhoto: !!draft.photo,
      thumb: draft.photo ? draft.photo.thumb : null
    });
    saveState(state);
    drainQueue();
    showToast("Ocorrência registrada.");
  } catch (err) {
    console.error(err);
    occDrafts.set(placeName, draft);
    showToast("Não foi possível salvar a ocorrência. Tente novamente.");
  }
  refreshOccBlock(gi);
}

async function removeOccurrence(gi, id) {
  const occurrence = (state.occurrences || []).find((o) => o.id === id);
  if (!occurrence || !confirm("Excluir esta ocorrência?")) return;
  setLoading(true, "Excluindo ocorrência...");
  try {
    await waitForDrain();
    const pending = (await getPendingUploads()).some((j) => j.id === occurrence.queueJobId);
    if (pending) {
      await removeUploadJob(occurrence.queueJobId); // ainda não foi enviada: basta tirar da fila
    } else {
      const { error } = await supabase.from("ronda_occurrences").delete().eq("id", id);
      if (error) throw error;
      if (occurrence.hasPhoto) {
        await supabase.storage.from("ronda-photos").remove([`${state.teamId}/${state.employeeId}/${state.rondaId}/occ-${id}.jpg`]);
      }
    }
    state.occurrences = state.occurrences.filter((o) => o.id !== id);
    saveState(state);
  } catch (err) {
    console.error(err);
    showToast("Não foi possível excluir agora. Verifique a internet e tente de novo.");
  } finally {
    setLoading(false);
    refreshOccBlock(gi);
  }
}

groupsContainer.addEventListener("input", (e) => {
  if (!e.target.classList.contains("occ-text")) return;
  const gi = Number(e.target.closest(".occ-block").dataset.occ);
  const draft = occDrafts.get(AREAS[gi].group);
  if (draft) draft.text = e.target.value;
});

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

// Decodifica o arquivo já corrigindo a rotação EXIF (fotos de câmera real trazem
// esse metadado; sem isso o canvas desenha a imagem deitada/espelhada).
async function loadImageSource(file) {
  if (window.createImageBitmap) {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (e) {
      try { return await createImageBitmap(file); } catch (e2) { /* cai no fallback abaixo */ }
    }
  }
  const objUrl = URL.createObjectURL(file);
  try {
    return await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Não foi possível ler a foto da câmera."));
      el.src = objUrl;
    });
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

// Redimensiona a foto, desenha carimbo de data/hora e devolve dataURLs + metadados
function processPhoto(file, now, areaName) {
  return withTimeout((async () => {
    const source = await loadImageSource(file);
    const srcW = source.width || source.naturalWidth;
    const srcH = source.height || source.naturalHeight;
    if (!srcW || !srcH) throw new Error("Foto inválida ou vazia.");

    const MAX_W = 1440;
    const scale = Math.min(1, MAX_W / srcW);
    const w = Math.round(srcW * scale);
    const h = Math.round(srcH * scale);

    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(source, 0, 0, w, h);
    if (source.close) source.close();

    const barH = Math.max(34, Math.round(h * 0.09));
    ctx.fillStyle = "rgba(7, 26, 51, 0.75)";
    ctx.fillRect(0, h - barH, w, barH);

    const fontSize = Math.max(15, Math.round(barH * 0.36));
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";

    ctx.font = `700 ${fontSize}px Arial, sans-serif`;
    ctx.textAlign = "left";
    ctx.fillText(areaName, 14, h - barH / 2 - fontSize * 0.55);

    ctx.font = `600 ${Math.round(fontSize * 0.86)}px Arial, sans-serif`;
    ctx.fillText(formatDateTime(now) + " • " + CONDO_NOME, 14, h - barH / 2 + fontSize * 0.55);

    const dataUrl = canvas.toDataURL("image/jpeg", 0.82);

    const thumbCanvas = document.createElement("canvas");
    const tW = Math.min(320, w);
    const tH = Math.round(h * (tW / w));
    thumbCanvas.width = tW; thumbCanvas.height = tH;
    thumbCanvas.getContext("2d").drawImage(canvas, 0, 0, tW, tH);
    const thumb = thumbCanvas.toDataURL("image/jpeg", 0.6);

    return { dataUrl, thumb, width: w, height: h, timestamp: now.toISOString() };
  })(), 20000, "Tempo esgotado ao processar a foto. Tente novamente.");
}

/* ---------------------------------------------------------
   GERAÇÃO DO PDF
--------------------------------------------------------- */
btnGerarRelatorio.addEventListener("click", async () => {
  const done = Object.values(state.areas).filter((a) => a.done).length;
  const occurrences = state.occurrences || [];
  const unsaved = [...occDrafts].find(([, d]) => d.text.trim() || d.photo);
  if (unsaved) {
    showToast(`Há uma ocorrência não salva em ${unsaved[0]}. Salve ou cancele antes de gerar o relatório.`, 4500);
    return;
  }
  if (done === 0 && occurrences.length === 0) {
    showToast("Registre ao menos um item antes de gerar o relatório.");
    return;
  }
  // Rondas iniciadas antes de o app pedir os dados do turno.
  if (!state.shiftTeam || !state.shiftStartedAt) {
    initSetupScreen();
    showScreen("setup");
    showToast("Informe quem está no turno e o horário de início.", 4500);
    return;
  }
  if (!state.shiftEndTime) {
    inputFimTurno.scrollIntoView({ block: "center" });
    inputFimTurno.focus();
    showToast("Informe o horário em que o turno terminou.");
    return;
  }
  const shiftEndedAt = resolveShiftEnd(state.shiftEndTime, state.shiftStartedAt).toISOString();
  setLoading(true, "Gerando relatório PDF...");
  try {
    const blob = await gerarRelatorioPDF({
      AREAS, FLAT_AREAS, stateAreas: state.areas,
      occurrences: await Promise.all(occurrences.map(async (o) => ({
        ...o,
        photo: o.hasPhoto ? await getPhoto(`occ-${o.id}`) : null
      }))),
      meta: {
        colaborador: state.colaborador,
        equipe: state.equipe,
        frequency: state.frequency ? FREQ_LABELS[state.frequency] : null,
        startedAt: state.startedAt,
        shiftTeam: state.shiftTeam,
        shiftStartedAt: state.shiftStartedAt,
        shiftEndedAt
      },
      getPhoto
    });
    lastPdfBlob = blob;

    // Vai pela fila para não se perder se o celular estiver sem internet.
    await enqueueUpload({
      kind: "finish",
      rondaId: state.rondaId,
      changes: {
        finished_at: new Date().toISOString(),
        shift_team: state.shiftTeam,
        shift_started_at: state.shiftStartedAt,
        shift_ended_at: shiftEndedAt
      }
    });
    waitForDrain().then(() => drainQueue()); // segundo plano, depois do envio que já estiver em curso

    // A ronda está encerrada assim que o relatório é gerado — limpa o
    // ponteiro local pra ela imediatamente, senão o colaborador conseguia
    // voltar e continuar editando a mesma ronda (adicionar fotos, mudar
    // observações) mesmo depois de já ter gerado o PDF.
    clearState();
    state = null;

    const pendentes = FLAT_AREAS.length - done;
    summaryText.textContent = `${done} de ${FLAT_AREAS.length} áreas concluídas` + (pendentes > 0 ? ` — ${pendentes} pendente(s).` : ".");
    showScreen("summary");
  } catch (err) {
    console.error(err);
    showToast("Erro ao gerar o PDF. Tente novamente.");
  } finally {
    setLoading(false);
  }
});

/* ---------------------------------------------------------
   TELA 3 - RESUMO / COMPARTILHAR
--------------------------------------------------------- */
function pdfFileName() {
  const d = new Date();
  return `Ronda_CampoBelissimo_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.pdf`;
}

btnShare.addEventListener("click", async () => {
  if (!lastPdfBlob) return;
  const file = new File([lastPdfBlob], pdfFileName(), { type: "application/pdf" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "Relatório de Ronda", text: `Relatório de ronda - ${CONDO_NOME}` });
    } catch (err) {
      if (err && err.name !== "AbortError") showToast("Não foi possível compartilhar o relatório.");
    }
  } else {
    showToast('Compartilhamento direto não disponível. Use "Baixar PDF".');
  }
});

btnDownload.addEventListener("click", () => {
  if (!lastPdfBlob) return;
  const url = URL.createObjectURL(lastPdfBlob);
  const a = document.createElement("a");
  a.href = url; a.download = pdfFileName();
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
});

btnNovaRonda.addEventListener("click", async () => {
  await clearPhotos();
  await clearSentUploads();
  clearState();
  state = null;
  lastPdfBlob = null;
  if (needsFrequency) selectPeriodicidade.value = "";
  initSetupScreen();
  showScreen("setup");
});

/* ---------------------------------------------------------
   INICIALIZAÇÃO
--------------------------------------------------------- */
(async function init() {
  setLoading(true, "Verificando sessão...");
  try {
    profile = await getSessionProfile();
  } catch (e) {
    profile = null;
  }
  setLoading(false);

  if (profile) {
    await afterLogin();
  } else {
    showScreen("login");
  }
})();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
