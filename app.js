const app = document.getElementById("app");
const supabaseClient = window.dentinhoSupabaseClient;
const isSecretaryPortal = window.DENTINHO_SECRETARIA_PORTAL === true;

let currentView = "login";
let currentPatientId = null;
let dentalStatus = "Cariado";
let currentRole = "Aluno";
let currentUserId = null;
let currentUserName = "";
let pendingAccounts = [];
let signupSchools = [];
let adminProfiles = [];
let adminSchools = [];

function getInitials(name) {
  return name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0])
    .join("")
    .toUpperCase() || "US";
}

const defaultPatient = () => ({
  id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
  identification: {
    name: "", birthDate: "", phone: "", sex: "Feminino",
    address: "", responsible: "", responsibleCpf: ""
  },
  medical: {},
  dental: {},
  habits: { items: [], brushing: "3 vezes ao dia", assistance: "Responsável auxilia", observations: "" },
  exam: {},
  odontogram: {},
  images: [],
  procedures: [
    { procedure: "Orientação de higiene", tooth: "—", date: "25/11/2026", status: "Concluído" }
  ],
  approval: { student: "Joana Martins", professor: "", consent: true, status: "Aguardando aprovação" },
  history: [],
  last: new Date().toLocaleDateString("pt-BR"),
  status: "Em análise"
});

function normalizePatient(row) {
  const stored = row.data && typeof row.data === "object" ? row.data : {};
  const fallback = defaultPatient();
  const status = row.status || stored.status || fallback.status;
  return {
    ...fallback,
    ...stored,
    id: row.id,
    ownerId: row.owner_id,
    identification: {
      ...fallback.identification,
      ...(stored.identification || {}),
      name: stored.identification?.name || row.name || ""
    },
    medical: { ...fallback.medical, ...(stored.medical || {}) },
    dental: { ...fallback.dental, ...(stored.dental || {}) },
    habits: { ...fallback.habits, ...(stored.habits || {}), items: Array.isArray(stored.habits?.items) ? stored.habits.items : [] },
    exam: { ...fallback.exam, ...(stored.exam || {}) },
    odontogram: stored.odontogram && typeof stored.odontogram === "object" ? stored.odontogram : {},
    images: Array.isArray(stored.images) ? stored.images : [],
    procedures: Array.isArray(stored.procedures) ? stored.procedures : [],
    approval: { ...fallback.approval, ...(stored.approval || {}) },
    history: Array.isArray(stored.history) ? stored.history : [],
    last: row.last_visit || stored.last || fallback.last,
    reviewGrade: row.review_grade === null || row.review_grade === undefined ? null : Number(row.review_grade),
    reviewComment: row.review_comment || "",
    reviewedBy: row.reviewed_by || "",
    status
  };
}

let patients = [];
let patientRecordsChannel = null;

async function loadPatients() {
  if (!supabaseClient || !currentUserId) {
    return { ok: false, error: "Sessão Supabase indisponível." };
  }

  const { data, error } = await supabaseClient
    .from("patient_records")
    .select("id, owner_id, name, status, last_visit, data, review_grade, review_comment, reviewed_by")
    .order("updated_at", { ascending: false });

  if (error) {
    return { ok: false, error: error.message };
  }

  patients = (data || []).map(normalizePatient);
  if (!currentPatientId && patients.length) {
    currentPatientId = patients[0].id;
  }
  return { ok: true };
}

function handlePatientRecordChange(payload) {
  const eventType = payload.eventType;
  const row = eventType === "DELETE" ? payload.old : payload.new;
  if (!row?.id) return;
  if (currentRole === "Aluno" && eventType !== "DELETE" && row.owner_id !== currentUserId) return;

  const patientIndex = patients.findIndex(patient => patient.id === row.id);
  const previousPatient = patientIndex >= 0 ? patients[patientIndex] : null;
  if (eventType === "DELETE") {
    if (patientIndex >= 0) patients.splice(patientIndex, 1);
    if (currentPatientId === row.id) {
      currentPatientId = patients[0]?.id || null;
      currentView = "dashboard";
    }
  } else {
    let updatedPatient = normalizePatient(row);
    if (
      currentRole === "Aluno" &&
      currentPatientId === updatedPatient.id &&
      previousPatient &&
      previousPatient.status !== updatedPatient.status
    ) {
      updatedPatient = {
        ...updatedPatient,
        identification: previousPatient.identification,
        medical: previousPatient.medical,
        dental: previousPatient.dental,
        habits: previousPatient.habits,
        exam: previousPatient.exam,
        odontogram: previousPatient.odontogram,
        images: previousPatient.images,
        procedures: previousPatient.procedures,
        approval: {
          ...updatedPatient.approval,
          consent: previousPatient.approval.consent,
          student: previousPatient.approval.student
        }
      };
    }

    if (patientIndex >= 0) {
      patients[patientIndex] = updatedPatient;
    } else {
      patients.unshift(updatedPatient);
    }
  }

  const shouldRender = [
    "dashboard",
    "historico",
    "professor-aprovacao",
    "pdf"
  ].includes(currentView) || currentPatientId === row.id;
  if (!shouldRender) return;

  const reviewDraft = currentRole === "Professor" && currentView === "professor-aprovacao"
    ? {
        grade: document.getElementById("studentGrade")?.value || "",
        reason: document.getElementById("returnReason")?.value || ""
      }
    : null;

  render();

  if (reviewDraft) {
    const gradeInput = document.getElementById("studentGrade");
    const reasonInput = document.getElementById("returnReason");
    if (gradeInput) gradeInput.value = reviewDraft.grade;
    if (reasonInput) reasonInput.value = reviewDraft.reason;
  }
}

async function stopPatientRealtimeUpdates() {
  if (!supabaseClient || !patientRecordsChannel) return;

  const channel = patientRecordsChannel;
  patientRecordsChannel = null;
  const status = await supabaseClient.removeChannel(channel);
  if (status !== "ok") {
    console.error(`Não foi possível encerrar o canal Realtime: ${status}`);
  }
}

async function startPatientRealtimeUpdates() {
  await stopPatientRealtimeUpdates();
  if (!supabaseClient || !currentUserId || currentRole === "Secretario") return;

  const channel = supabaseClient.channel(`patient-records-${currentUserId}`);
  const config = {
    schema: "public",
    table: "patient_records"
  };
  if (currentRole === "Aluno") {
    config.filter = `owner_id=eq.${currentUserId}`;
    channel
      .on("postgres_changes", { ...config, event: "INSERT" }, handlePatientRecordChange)
      .on("postgres_changes", { ...config, event: "UPDATE" }, handlePatientRecordChange);
  } else {
    channel.on("postgres_changes", { ...config, event: "*" }, handlePatientRecordChange);
  }

  patientRecordsChannel = channel.subscribe((status, error) => {
    if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      console.error("Falha na assinatura Realtime de prontuários:", error || status);
      showToast("Atualizações em tempo real indisponíveis. Verifique a publicação Realtime do Supabase.");
    }
  });
}

async function loadPendingAccounts() {
  if (!supabaseClient || currentRole !== "Secretario") {
    return { ok: true };
  }

  const { data, error } = await supabaseClient
    .from("profiles")
    .select("id, full_name, role, account_status, created_at, school_id")
    .order("created_at", { ascending: false });

  if (error) {
    return { ok: false, error: error.message };
  }

  pendingAccounts = (data || []).filter(profile => profile.account_status === "Pendente");
  return { ok: true };
}

async function loadSignupSchools() {
  const schoolSelect = document.getElementById("signupSchool");
  if (!schoolSelect || !supabaseClient) return;

  const { data, error } = await supabaseClient
    .from("schools")
    .select("id, name")
    .eq("active", true)
    .order("name");

  if (error) {
    showToast(`Não foi possível carregar as escolas: ${error.message}`);
    return;
  }

  signupSchools = data || [];
  schoolSelect.innerHTML = `<option value="">Selecione uma escola</option>` +
    signupSchools.map(school =>
      `<option value="${esc(school.id)}">${esc(school.name)}</option>`
    ).join("");
}

async function loadAdminData() {
  const [profilesResult, schoolsResult] = await Promise.all([
    supabaseClient
      .from("profiles")
      .select("id, full_name, role, account_status, school_id, created_at")
      .order("created_at", { ascending: false }),
    supabaseClient
      .from("schools")
      .select("id, name, active, created_at")
      .order("name")
  ]);

  if (profilesResult.error || schoolsResult.error) {
    return {
      ok: false,
      error: profilesResult.error?.message || schoolsResult.error?.message
    };
  }

  adminProfiles = profilesResult.data || [];
  adminSchools = schoolsResult.data || [];
  return { ok: true };
}

async function listUserImagePaths(userId, folder = userId) {
  const paths = [];
  let offset = 0;
  const limit = 1000;

  while (true) {
    const { data, error } = await supabaseClient.storage
      .from("radiografia")
      .list(folder, { limit, offset });
    if (error) throw error;

    for (const item of data || []) {
      const path = `${folder}/${item.name}`;
      if (item.id === null) {
        const nestedPaths = await listUserImagePaths(userId, path);
        for (const nestedPath of nestedPaths) paths.push(nestedPath);
      } else {
        paths.push(path);
      }
    }

    if (!data || data.length < limit) break;
    offset += limit;
  }

  return paths;
}

async function savePatients(patient = getCurrentPatient()) {
  if (!supabaseClient || !currentUserId || !patient) {
    showToast("Não foi possível salvar: sessão Supabase indisponível.");
    return false;
  }

  if (currentRole !== "Aluno") {
    showToast("Professores não podem editar os dados do prontuário.");
    return false;
  }

  const patientData = { ...patient };
  delete patientData.reviewGrade;
  delete patientData.reviewComment;
  delete patientData.reviewedBy;

  const record = {
    id: patient.id,
    owner_id: currentUserId,
    name: patient.identification?.name || "",
    status: patient.status || "Em análise",
    last_visit: patient.last || "",
    data: patientData
  };
  const query = supabaseClient.from("patient_records");
  const result = patient.ownerId === currentUserId
    ? await query.update(record).eq("id", patient.id).eq("owner_id", currentUserId).select("id").maybeSingle()
    : await query.insert(record).select("id").single();

  if (result.error) {
    showToast(`Erro ao salvar prontuário: ${result.error.message}`);
    return false;
  }
  if (!result.data) {
    showToast("Não foi possível salvar: prontuário não encontrado ou sem permissão.");
    return false;
  }

  patient.ownerId = currentUserId;
  return true;
}

function getCurrentPatient() {
  return patients.find(p => p.id === currentPatientId) || patients[0];
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c]);
}

function icon(name) {
  return `<i data-lucide="${name}"></i>`;
}

function initIcons() {
  if (window.lucide) window.lucide.createIcons();
}

function calculateAge(birthDate) {
  if (!birthDate) return "";
  const birth = new Date(birthDate + "T00:00:00");
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const month = today.getMonth() - birth.getMonth();
  if (month < 0 || (month === 0 && today.getDate() < birth.getDate())) age--;
  return age >= 0 ? `${age} ${age === 1 ? "ano" : "anos"}` : "";
}

function showToast(message = "Alterações salvas") {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.querySelector("span").textContent = message;
  toast.classList.add("show");
  setTimeout(() => toast.classList.remove("show"), 2200);
}

async function activateSession(user, expectedRole, requestedName = "") {
  const { data: profile, error } = await supabaseClient
    .from("profiles")
    .select("full_name, role, account_status, school_id")
    .eq("id", user.id)
    .single();

  if (error || !profile) {
    await supabaseClient.auth.signOut();
    showToast(`Não foi possível carregar o perfil: ${error?.message || "Perfil ausente"}`);
    return false;
  }

  if (isSecretaryPortal && profile.role !== "Secretario") {
    await supabaseClient.auth.signOut();
    showToast("Este portal é exclusivo para contas da secretaria.");
    return false;
  }

  if (isSecretaryPortal && profile.role === "Secretario" && !profile.school_id) {
    await supabaseClient.auth.signOut();
    showToast("Solicite ao Super Admin a associação da sua conta a uma escola.");
    return false;
  }

  if (!isSecretaryPortal && profile.role === "Secretario") {
    await supabaseClient.auth.signOut();
    showToast("A secretaria deve entrar pelo portal separado.");
    return false;
  }

  if (profile.account_status !== "Aprovado") {
    await supabaseClient.auth.signOut();
    const message = profile.account_status === "Rejeitado"
      ? "Seu cadastro foi rejeitado pela secretaria."
      : "Seu cadastro ainda aguarda aprovação da secretaria.";
    showToast(message);
    return false;
  }

  if (profile.role !== "SuperAdmin" && expectedRole && profile.role !== expectedRole) {
    await supabaseClient.auth.signOut();
    showToast(`Esta conta está cadastrada como ${profile.role}. Selecione esse perfil para entrar.`);
    return false;
  }

  currentUserId = user.id;
  currentRole = profile.role;
  currentUserName = profile.full_name || requestedName || "Usuário";

  if (requestedName && requestedName !== profile.full_name) {
    const { error: updateError } = await supabaseClient
      .from("profiles")
      .update({ full_name: requestedName })
      .eq("id", user.id);
    if (updateError) {
      showToast(`Não foi possível atualizar o nome do perfil: ${updateError.message}`);
    } else {
      currentUserName = requestedName;
    }
  }

  currentView = "dashboard";
  if (currentRole === "SuperAdmin") {
    const adminResult = await loadAdminData();
    if (!adminResult.ok) {
      await supabaseClient.auth.signOut();
      currentUserId = null;
      currentRole = "Aluno";
      currentView = "login";
      render();
      showToast(`Erro ao carregar o painel administrativo: ${adminResult.error}`);
      return false;
    }
    currentView = "superadmin-accounts";
    render();
    return true;
  }

  if (currentRole === "Secretario") {
    const accountsResult = await loadPendingAccounts();
    if (!accountsResult.ok) {
      await supabaseClient.auth.signOut();
      currentUserId = null;
      pendingAccounts = [];
      currentView = "login";
      render();
      showToast(`Erro ao carregar cadastros: ${accountsResult.error}`);
      return false;
    }
    currentView = "secretaria-aprovacao";
    render();
    return true;
  }

  const loadResult = await loadPatients();
  if (!loadResult.ok) {
    await supabaseClient.auth.signOut();
    currentUserId = null;
    patients = [];
    currentView = "login";
    render();
    showToast(`Erro ao carregar prontuários: ${loadResult.error}`);
    return false;
  }

  render();
  startPatientRealtimeUpdates().catch(error => {
    console.error("Não foi possível iniciar as atualizações em tempo real:", error);
    showToast("Não foi possível iniciar as atualizações em tempo real.");
  });
  return true;
}

function loginView() {
  app.innerHTML = `
    <main class="login-page">
      <section class="login-brand">
        <div class="brand-art"><div class="logo-lockup"><div class="tooth-logo"><img src="logo.png" alt="Dentinho Tech"></div><p class="brand-slogan">O prontuário na palma da mão</p></div></div>
      </section>
      <section class="login-panel">
        <form class="login-card" id="loginForm">
          <h1>${isSecretaryPortal ? "Acesso da secretaria" : "Bem-vindo(a)"}</h1><p class="subtitle">${isSecretaryPortal ? "Entre para aprovar os cadastros do sistema" : "Acesse o prontuário odontológico"}</p>
          ${isSecretaryPortal ? "" : `<div class="field"><label for="fullName">Nome completo</label><div class="input-wrap">${icon("user")}<input id="fullName" type="text" value="${esc(currentUserName)}" placeholder="Digite seu nome completo" required></div></div>`}
          <div class="field"><label for="email">E-mail</label><div class="input-wrap">${icon("mail")}<input id="email" type="email" placeholder="nome@universidade.com" required></div></div>
          <div class="field"><label for="password">Senha</label><div class="input-wrap">${icon("lock-keyhole")}<input id="password" type="password" placeholder="Digite sua senha" required></div></div>
          ${isSecretaryPortal ? "" : `<label class="field-label">Perfil de acesso</label>
          <div class="role-row">
            <label class="role-option"><input type="radio" name="role" value="Aluno" checked><span>${icon("graduation-cap")} Aluno</span></label>
            <label class="role-option"><input type="radio" name="role" value="Professor"><span>${icon("user-round")} Professor</span></label>
          </div>`}
          ${isSecretaryPortal ? "" : `<div class="field"><label for="signupSchool">Escola para o cadastro</label><div class="input-wrap"><select id="signupSchool"><option value="">Carregando escolas...</option></select></div></div>`}
          <div class="login-actions"><label class="remember"><input type="checkbox" checked> Lembrar-me</label><button type="button" class="text-button" id="forgotPassword">Esqueceu a senha?</button></div>
          <button class="btn btn-primary btn-full" type="submit">Entrar ${icon("arrow-right")}</button>
          ${isSecretaryPortal ? "" : `<button class="btn btn-outline btn-full" type="button" id="signupButton" style="margin-top:10px">Criar conta</button>`}
          <button class="text-button" type="button" id="resendConfirmation" style="display:block;margin:14px auto 0">Reenviar confirmação de e-mail</button>
        </form>
      </section>
      <div class="toast" id="toast">${icon("circle-check")}<span>Solicitação de recuperação enviada</span></div>
    </main>`;
  document.getElementById("loginForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (!supabaseClient) {
      showToast("Configure a URL e a chave anon do Supabase em supabase-config.js.");
      return;
    }

    const requestedRole = isSecretaryPortal
      ? "Secretario"
      : document.querySelector('input[name="role"]:checked')?.value || "Aluno";
    const requestedName = document.getElementById("fullName")?.value.trim() || "";
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;

    const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) {
      showToast(`Não foi possível entrar: ${error.message}`);
      return;
    }

    await activateSession(data.user, requestedRole, requestedName);
  });
  document.getElementById("signupButton")?.addEventListener("click", async () => {
    if (!supabaseClient) {
      showToast("Configure a URL e a chave anon do Supabase em supabase-config.js.");
      return;
    }

    const name = document.getElementById("fullName").value.trim();
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    const requestedRole = document.querySelector('input[name="role"]:checked')?.value || "Aluno";
    const schoolId = document.getElementById("signupSchool")?.value || "";
    if (!["Aluno", "Professor"].includes(requestedRole)) {
      showToast("O cadastro público está disponível somente para alunos e professores.");
      return;
    }
    if (!name || !email || password.length < 8) {
      showToast("Informe nome, e-mail válido e senha com pelo menos 8 caracteres.");
      return;
    }
    if (!schoolId) {
      showToast("Selecione a escola para solicitar o cadastro.");
      return;
    }

    const { data, error } = await supabaseClient.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: name,
          requested_role: requestedRole,
          school_id: schoolId
        },
        emailRedirectTo: window.location.origin + window.location.pathname
      }
    });
    if (error) {
      showToast(`Não foi possível criar a conta: ${error.message}`);
      return;
    }
    if (!data.session) {
      showToast("Conta criada. Confirme o endereço pelo link enviado ao seu e-mail para entrar.");
      return;
    }
    await activateSession(data.user, requestedRole, name);
  });
  document.getElementById("resendConfirmation").addEventListener("click", async () => {
    const email = document.getElementById("email").value.trim();
    if (!supabaseClient || !email) {
      showToast("Informe o e-mail usado no cadastro.");
      return;
    }

    const { error } = await supabaseClient.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: window.location.origin + window.location.pathname }
    });
    showToast(error
      ? `Não foi possível reenviar: ${error.message}`
      : "Se o cadastro estiver aguardando confirmação, enviaremos um novo link.");
  });
  document.getElementById("forgotPassword").addEventListener("click", async () => {
    const email = document.getElementById("email").value.trim();
    if (!supabaseClient || !email) {
      showToast("Informe seu e-mail e configure o Supabase para solicitar a recuperação.");
      return;
    }
    const { error } = await supabaseClient.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname
    });
    showToast(error ? `Erro ao solicitar recuperação: ${error.message}` : "Solicitação de recuperação enviada por e-mail.");
  });
  initIcons();
  loadSignupSchools();
}

function adminSchoolOptions(selectedSchoolId = "") {
  const options = [`<option value="">Sem escola</option>`];
  for (const school of adminSchools) {
    const label = school.active ? school.name : `${school.name} (inativa)`;
    options.push(
      `<option value="${esc(school.id)}" ${school.id === selectedSchoolId ? "selected" : ""}>${esc(label)}</option>`
    );
  }
  return options.join("");
}

function superAdminAccountsView() {
  const rows = adminProfiles.map(profile => {
    const isSelf = profile.id === currentUserId;
    const createdAt = profile.created_at
      ? new Date(profile.created_at).toLocaleDateString("pt-BR")
      : "—";
    return `
      <tr>
        <td>${esc(profile.full_name || "Sem nome")}<small class="admin-account-id">${esc(profile.id)}</small></td>
        <td><select class="form-control admin-select" data-admin-role="${esc(profile.id)}" ${isSelf ? "disabled" : ""}>
          <option value="Aluno" ${profile.role === "Aluno" ? "selected" : ""}>Aluno</option>
          <option value="Professor" ${profile.role === "Professor" ? "selected" : ""}>Professor</option>
          <option value="Secretario" ${profile.role === "Secretario" ? "selected" : ""}>Secretário/Diretor</option>
          <option value="SuperAdmin" ${profile.role === "SuperAdmin" ? "selected" : ""}>Super Admin</option>
        </select></td>
        <td><select class="form-control admin-select" data-admin-status="${esc(profile.id)}" ${isSelf ? "disabled" : ""}>
          <option value="Pendente" ${profile.account_status === "Pendente" ? "selected" : ""}>Pendente</option>
          <option value="Aprovado" ${profile.account_status === "Aprovado" ? "selected" : ""}>Aprovado</option>
          <option value="Rejeitado" ${profile.account_status === "Rejeitado" ? "selected" : ""}>Rejeitado</option>
        </select></td>
        <td><select class="form-control admin-select" data-admin-school="${esc(profile.id)}" ${isSelf ? "disabled" : ""}>
          ${adminSchoolOptions(profile.school_id)}
        </select></td>
        <td>${createdAt}</td>
        <td><div class="admin-account-actions">
          <button class="btn btn-primary" type="button" data-admin-save="${esc(profile.id)}" ${isSelf ? "disabled" : ""}>${icon("save")} Salvar</button>
          <button class="btn btn-danger" type="button" data-admin-delete="${esc(profile.id)}" ${isSelf ? "disabled" : ""}>${icon("trash-2")} Excluir</button>
        </div></td>
      </tr>`;
  }).join("");

  return `
    <div class="page-heading">
      <div><h1>Usuários e equipes</h1><p>Consulte todas as contas, atribua escolas e gerencie os papéis.</p></div>
      <button class="btn btn-outline" type="button" id="refreshAdmin">${icon("refresh-cw")} Atualizar</button>
    </div>
    <section class="card">
      <div class="card-header">
        <h2>${adminProfiles.length} contas cadastradas</h2>
        <span>Para criar uma secretaria/diretor, selecione essa função em uma conta existente.</span>
      </div>
      <div class="admin-table-wrap">
        <table class="patient-table admin-table">
          <thead><tr><th>Nome / ID</th><th>Função</th><th>Status</th><th>Escola</th><th>Cadastro</th><th>Ações</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="6">Nenhuma conta cadastrada.</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;
}

function superAdminSchoolsView() {
  const rows = adminSchools.map(school => `
    <tr>
      <td>${esc(school.name)}</td>
      <td><span class="status ${school.active ? "complete" : "pending"}">${school.active ? "Ativa" : "Inativa"}</span></td>
      <td><button class="btn btn-outline" type="button" data-toggle-school="${esc(school.id)}">${school.active ? "Desativar" : "Ativar"}</button></td>
    </tr>`).join("");

  return `
    <div class="page-heading">
      <div><h1>Escolas</h1><p>Cadastre e mantenha as escolas disponíveis para novos alunos e professores.</p></div>
      <button class="btn btn-outline" type="button" id="refreshAdmin">${icon("refresh-cw")} Atualizar</button>
    </div>
    <section class="card admin-school-card">
      <form id="createSchoolForm" class="admin-school-form">
        <label class="field"><span class="field-label">Nome da escola</span><input class="form-control" id="newSchoolName" maxlength="160" required></label>
        <button class="btn btn-primary" type="submit">${icon("plus")} Cadastrar escola</button>
      </form>
      <div class="admin-table-wrap">
        <table class="patient-table admin-table">
          <thead><tr><th>Escola</th><th>Status</th><th>Ação</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="3">Nenhuma escola cadastrada.</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;
}

function shell(content) {
  const professorMenu = currentRole === "Professor";
  const secretaryMenu = currentRole === "Secretario";
  const superAdminMenu = currentRole === "SuperAdmin";
  const profileName = currentUserName || (superAdminMenu ? "Super Admin" : secretaryMenu ? "Secretaria" : professorMenu ? "Professor" : "Aluno");
  if (isSecretaryPortal) {
    app.innerHTML = `
      <div class="secretary-portal">
        <header class="secretary-portal-header">
          <div class="side-brand"><div class="side-mark"><img src="logo.png" alt=""></div><div class="side-name">DENTINHO TECH<small>Portal da secretaria</small></div></div>
          <div class="secretary-session"><strong>${esc(profileName)}</strong><button class="btn btn-outline" id="logout">${icon("log-out")} Sair</button></div>
        </header>
        <main class="secretary-portal-content">${content}</main>
      </div>
      <div class="toast" id="toast">${icon("circle-check")}<span>Alterações salvas</span></div>`;
    return;
  }

  const navigation = superAdminMenu
    ? `<button class="nav-item ${currentView === "superadmin-accounts" ? "active" : ""}" data-view="superadmin-accounts">${icon("users")}<span>Usuários e equipes</span></button>
      <button class="nav-item ${currentView === "superadmin-schools" ? "active" : ""}" data-view="superadmin-schools">${icon("school")}<span>Escolas</span></button>`
    : secretaryMenu
    ? `<button class="nav-item ${currentView === "secretaria-aprovacao" ? "active" : ""}" data-view="secretaria-aprovacao">${icon("shield-check")}<span>Aprovar cadastros</span></button>`
    : `<button class="nav-item ${currentView === "dashboard" ? "active" : ""}" data-view="dashboard">${icon("layout-dashboard")}<span>Painel inicial</span></button>
      ${professorMenu
        ? `<button class="nav-item ${currentView === "professor-aprovacao" ? "active" : ""}" data-view="professor-aprovacao">${icon("badge-check")}<span>Aprovações</span></button>`
        : `<button class="nav-item" data-view="identificacao">${icon("clipboard-plus")}<span>Prontuários</span></button>
          <button class="nav-item ${currentView === "historico" ? "active" : ""}" data-view="historico">${icon("folder-clock")}<span>Histórico</span></button>
          <div class="nav-section">Atendimento</div>
          <button class="nav-item" data-view="odontograma">${icon("scan-line")}<span>Odontograma</span></button>
          <button class="nav-item" data-view="plano">${icon("calendar-check")}<span>Plano de tratamento</span></button>
          <button class="nav-item" data-view="aprovacao">${icon("badge-check")}<span>Solicitar aprovação</span></button>`}`;
  app.innerHTML = `
    <div class="app-shell">
      <aside class="sidebar" id="sidebar">
        <div class="side-brand"><div class="side-mark"><img src="logo.png" alt=""></div><div class="side-name">DENTINHO TECH<small>${superAdminMenu ? "Administração geral" : "Odontopediatria"}</small></div></div>
        <nav class="side-nav">
          ${navigation}
          <button class="nav-item logout-nav" id="logout" type="button" aria-label="Sair da conta" title="Sair da conta">${icon("log-out")}<span>Sair</span></button>
        </nav>
        <div class="side-profile"><div class="avatar">${esc(getInitials(profileName))}</div><div class="profile-copy"><strong>${esc(profileName)}</strong><span>${superAdminMenu ? "Super Administrador" : secretaryMenu ? "Secretaria" : professorMenu ? "Professor(a)" : "Aluno(a)"}</span></div></div>
      </aside>
      <main class="main">
        <header class="topbar">
          <button class="icon-btn mobile-menu" id="mobileMenu">${icon("menu")}</button>
          ${superAdminMenu ? `<strong class="topbar-label">Painel do Super Administrador</strong>` : `<div class="top-search">${icon("search")}<input id="globalSearch" placeholder="Buscar paciente pelo nome..."></div>
          <div class="top-actions"><button class="icon-btn" id="notifications">${icon("bell")}</button></div>`}
        </header>
        <div class="content">${content}</div>
      </main>
    </div>
    <div class="toast" id="toast">${icon("circle-check")}<span>Alterações salvas</span></div>`;
}

function heading(title) {
  const patient = getCurrentPatient();
  const returnFeedback = currentRole === "Aluno" && patient.status === "Devolvido para edição"
    ? `<div class="review-feedback"><strong>Prontuário devolvido para edição por ${esc(patient.reviewedBy || "Professor")}</strong><p>${esc(patient.reviewComment)}</p><span>Corrija o prontuário e envie novamente para avaliação.</span></div>`
    : "";
  return `<div class="page-heading"><div><div class="breadcrumb">Prontuários / <span>${title}</span></div><h1>${title}</h1><p>Paciente: ${esc(patient.identification.name || "Novo paciente")}</p></div><button class="btn btn-outline" id="saveBtn">${icon("save")} Salvar</button></div>${returnFeedback}`;
}

function dashboardView() {
  if (currentRole === "Professor") return professorDashboardView();
  const approved = patients.filter(p => p.status === "Aprovado").length;
  const waiting = patients.filter(p => p.status === "Aguardando aprovação").length;
  const returned = patients.filter(p => p.status === "Devolvido para edição").length;
  const rows = patients.map(p => `
    <tr>
      <td><div class="patient-name"><div class="patient-avatar">${esc((p.identification.name || "NP").split(" ").map(n => n[0]).join("").slice(0,2))}</div>${esc(p.identification.name || "Novo paciente")}</div></td>
      <td>${esc(calculateAge(p.identification.birthDate) || "—")}</td><td>${esc(p.last)}</td>
      <td><span class="status ${p.status === "Aprovado" ? "complete" : p.status === "Em atendimento" ? "" : "pending"}">${esc(p.status)}</span></td>
      <td><button class="table-action" data-open="${p.id}">Abrir</button></td>
    </tr>`).join("");
  return `
    <div class="page-heading"><div><h1>Olá, ${esc(currentUserName || "Aluno")}!</h1><p>Bem-vinda ao seu prontuário odontológico.</p></div></div>
    <section class="dashboard-grid">
      <article class="stat-card"><div class="stat-icon">${icon("users")}</div><div><strong>${patients.length}</strong><span>Pacientes cadastrados</span></div></article>
      <article class="stat-card"><div class="stat-icon green">${icon("circle-check")}</div><div><strong>${approved}</strong><span>Prontuários aprovados</span></div></article>
      <article class="stat-card"><div class="stat-icon orange">${icon("clock-3")}</div><div><strong>${waiting}</strong><span>Aguardando aprovação</span></div></article>
      <article class="stat-card"><div class="stat-icon orange">${icon("rotate-ccw")}</div><div><strong>${returned}</strong><span>Devolvidos para edição</span></div></article>
    </section>
    <section class="quick-actions">
      <button class="action-card primary" id="newPatient"><div class="action-icon">${icon("user-plus")}</div><div><strong>Cadastrar novo paciente</strong><span>Iniciar novo prontuário</span></div></button>
      <button class="action-card" data-view="historico"><div class="action-icon">${icon("search")}</div><div><strong>Buscar paciente</strong><span>Localizar prontuário existente</span></div></button>
    </section>
    <section class="card"><div class="card-header"><h2>Pacientes recentes</h2><button class="text-button" data-view="historico">Ver todos</button></div>
      <table class="patient-table"><thead><tr><th>Paciente</th><th>Idade</th><th>Última consulta</th><th>Status</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="5">Nenhum paciente cadastrado</td></tr>`}</tbody></table>
    </section>`;
}

function professorDashboardView() {
  const waiting = patients.filter(p =>
    p.status === "Aguardando aprovação" ||
    p.approval?.status === "Solicitação enviada"
  );
  const approved = patients.filter(p => p.status === "Aprovado");
  const rows = waiting.map(p => `
    <tr>
      <td><div class="patient-name"><div class="patient-avatar">${esc((p.identification.name || "NP").split(" ").map(n => n[0]).join("").slice(0,2))}</div>${esc(p.identification.name || "Novo paciente")}</div></td>
      <td>${esc(p.approval.student)}</td><td>${esc(p.last)}</td>
      <td><span class="status pending">Aguardando revisão</span></td>
      <td><button class="table-action" data-review="${p.id}">Revisar</button></td>
    </tr>`).join("");

  return `
    <div class="page-heading"><div><h1>Olá, ${esc(currentUserName || "Professor")}!</h1><p>Área de revisão e aprovação dos prontuários</p></div></div>
    <section class="dashboard-grid">
      <article class="stat-card"><div class="stat-icon orange">${icon("clock-3")}</div><div><strong>${waiting.length}</strong><span>Aguardando sua aprovação</span></div></article>
      <article class="stat-card"><div class="stat-icon green">${icon("badge-check")}</div><div><strong>${approved.length}</strong><span>Prontuários aprovados</span></div></article>
      <article class="stat-card"><div class="stat-icon">${icon("users")}</div><div><strong>${patients.length}</strong><span>Pacientes cadastrados</span></div></article>
    </section>
    <section class="card" style="margin-top:18px">
      <div class="card-header"><h2>Solicitações de aprovação</h2><button class="text-button" data-view="professor-aprovacao">Ver todas</button></div>
      <table class="patient-table"><thead><tr><th>Paciente</th><th>Aluno</th><th>Solicitado em</th><th>Status</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="5">Nenhum prontuário aguardando aprovação</td></tr>`}</tbody></table>
    </section>`;
}

function professorApprovalView() {
  const waiting = patients.filter(p =>
    p.status === "Aguardando aprovação" ||
    p.approval?.status === "Solicitação enviada"
  );
  const approved = patients.filter(p => p.status === "Aprovado");
  const selected = patients.find(p => p.id === currentPatientId);

  const patientRows = [...waiting, ...approved].map(p => `
    <tr>
      <td><div class="patient-name"><div class="patient-avatar">${esc((p.identification.name || "NP").split(" ").map(n => n[0]).join("").slice(0,2))}</div>${esc(p.identification.name || "Novo paciente")}</div></td>
      <td>${esc(p.approval.student)}</td><td>${esc(p.last)}</td>
      <td><span class="status ${p.status === "Aprovado" ? "complete" : "pending"}">${esc(p.status === "Aprovado" ? "Aprovado" : "Aguardando revisão")}</span></td>
      <td><button class="table-action" data-review="${p.id}">${p.status === "Aprovado" ? "Abrir" : "Revisar"}</button></td>
    </tr>`).join("");

  const isWaiting = selected && (
    selected.status === "Aguardando aprovação" ||
    selected.approval?.status === "Solicitação enviada"
  );
  const reviewPanel = selected && (isWaiting || selected.status === "Aprovado") ? `
    <section class="card form-card" style="margin-top:16px">
      <div class="form-card-header"><h2>Revisão: ${esc(selected.identification.name || "Novo paciente")}</h2><span class="status ${selected.status === "Aprovado" ? "complete" : "pending"}">${esc(selected.status)}</span></div>
      <div class="form-grid">
        <div class="field"><label>Responsável</label><input class="form-control" value="${esc(selected.identification.responsible)}" readonly></div>
        <div class="field"><label>Aluno responsável</label><input class="form-control" value="${esc(selected.approval.student)}" readonly></div>
        ${selected.status === "Aprovado" ? `
          <div class="field"><label>Assinatura do professor</label><input class="form-control" value="${esc(selected.reviewedBy || selected.approval.professor)}" readonly></div>
          <div class="field"><label>Nota do aluno</label><input class="form-control" value="${selected.reviewGrade === null ? "Sem nota registrada" : `${esc(selected.reviewGrade)} / 10`}" readonly></div>
          ${selected.reviewComment ? `<div class="field wide"><label>Justificativa registrada</label><textarea class="form-control" readonly>${esc(selected.reviewComment)}</textarea></div>` : ""}` : `
          <div class="field"><label>Assinatura do professor *</label><input class="form-control" id="professorSignature" value="${esc(currentUserName)}"></div>
          <div class="field"><label>Nota do aluno (0 a 10) *</label><input class="form-control" id="studentGrade" type="number" min="0" max="10" step="0.1" required></div>
          <div class="field wide"><label>Justificativa para devolução</label><textarea class="form-control" id="returnReason" maxlength="2000" placeholder="Obrigatória apenas ao devolver para edição"></textarea></div>`}
      </div>
      ${selected.status === "Aprovado" ? `
        <div class="form-footer"><button class="btn btn-outline" data-view="professor-aprovacao">${icon("arrow-left")} Voltar</button><button class="btn btn-secondary" data-view="pdf">${icon("file-text")} Visualizar prontuário</button></div>` : `
        <div class="form-footer"><button class="btn btn-outline" data-view="professor-aprovacao">${icon("arrow-left")} Voltar</button><button class="btn btn-secondary" data-view="pdf">${icon("file-text")} Visualizar prontuário</button><button class="btn btn-secondary" id="returnPatient">${icon("rotate-ccw")} Devolver para edição</button><button class="btn btn-primary" id="approvePatient">${icon("badge-check")} Assinar e aprovar</button></div>`}
    </section>` : "";

  return `
    <div class="page-heading"><div><h1>Aprovações do professor</h1><p>Revise os prontuários enviados pelos alunos</p></div></div>
    <section class="card">
      <div class="card-header"><h2>Prontuários para revisão</h2></div>
      <table class="patient-table"><thead><tr><th>Paciente</th><th>Aluno</th><th>Data</th><th>Status</th><th></th></tr></thead><tbody>${patientRows || `<tr><td colspan="5">Nenhuma solicitação disponível</td></tr>`}</tbody></table>
    </section>
    ${reviewPanel}`;
}

function secretariaApprovalView() {
  const rows = pendingAccounts.map(profile => `
    <tr data-account-row="${profile.id}">
      <td>${esc(profile.full_name || "Sem nome")}</td>
      <td>${esc(profile.id)}</td>
      <td><span class="status pending">Pendente</span></td>
      <td>
        <select class="form-control account-role" data-account-role="${profile.id}">
          <option value="Aluno" ${profile.role === "Aluno" ? "selected" : ""}>Aluno</option>
          <option value="Professor" ${profile.role === "Professor" ? "selected" : ""}>Professor</option>
        </select>
      </td>
      <td>
        <button class="btn btn-primary" data-approve-account="${profile.id}">${icon("badge-check")} Aprovar</button>
        <button class="btn btn-outline" data-reject-account="${profile.id}">${icon("circle-x")} Rejeitar</button>
      </td>
    </tr>`).join("");

  return `
    <div class="page-heading">
      <div><h1>Aprovação de cadastros</h1><p>Contas aguardando autorização da secretaria</p></div>
    </div>
    <section class="card">
      <div class="card-header"><h2>Cadastros pendentes</h2><strong>${pendingAccounts.length}</strong></div>
      <table class="patient-table">
        <thead><tr><th>Nome</th><th>ID</th><th>Status</th><th>Papel</th><th>Ação</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5">Nenhum cadastro pendente</td></tr>`}</tbody>
      </table>
    </section>`;
}

const steps = [
  ["identificacao","Identificação"],["anamnese-medica","Anamnese médica"],["anamnese-odontologica","Anamnese odontológica"],
  ["habitos","Hábitos"],["exame","Exame clínico"],["odontograma","Odontograma"],["imagens","Exames de imagem"],
  ["plano","Plano"],["aprovacao","Aprovação"],["historico","Histórico"],["pdf","PDF"]
];

function stepList(active) {
  const index = steps.findIndex(s => s[0] === active);
  return `<aside class="card steps-card">${steps.map((s,i) => `<button class="step-item ${i === index ? "active" : ""}" data-view="${s[0]}"><span class="step-num">${i + 1}</span><span>${s[1]}</span></button>`).join("")}</aside>`;
}

function identificationView() {
  const patient = getCurrentPatient();
  const data = patient.identification;
  return `${heading("Identificação")}
    <div class="wizard-layout">${stepList("identificacao")}<section class="card form-card">
      <div class="form-card-header"><h2>Dados da criança</h2><span class="status pending">${esc(patient.status)}</span></div>
      <div class="form-grid">
        <div class="field wide"><label>Nome completo da criança *</label><input class="form-control" id="patientName" data-field="identification.name" value="${esc(data.name)}" placeholder="Digite o nome completo"></div>
        <div class="field"><label>Data de nascimento</label><input class="form-control" id="birthDate" type="date" data-field="identification.birthDate" value="${esc(data.birthDate)}"></div>
        <div class="field"><label>Idade</label><input class="form-control" id="patientAge" value="${esc(calculateAge(data.birthDate))}" readonly></div>
        <div class="field"><label>Telefone</label><input class="form-control" data-field="identification.phone" value="${esc(data.phone)}" placeholder="(00) 00000-0000"></div>
        <div class="field"><label>Sexo</label><select class="form-control" data-field="identification.sex"><option ${data.sex === "Feminino" ? "selected" : ""}>Feminino</option><option ${data.sex === "Masculino" ? "selected" : ""}>Masculino</option></select></div>
        <div class="field wide"><label>Endereço</label><input class="form-control" data-field="identification.address" value="${esc(data.address)}"></div>
        <div class="field"><label>Nome do responsável</label><input class="form-control" data-field="identification.responsible" value="${esc(data.responsible)}"></div>
        <div class="field"><label>CPF do responsável</label><input class="form-control" data-field="identification.responsibleCpf" value="${esc(data.responsibleCpf)}"></div>
      </div>
      <div class="form-footer"><button class="btn btn-outline" data-view="dashboard">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="anamnese-medica">Continuar ${icon("arrow-right")}</button></div>
    </section></div>`;
}

function yesNo(title, section, key, value) {
  return `<div class="field"><label>${title}</label><div class="choice-grid">
    ${["Não","Sim","Não sabe"].map(option => `<label class="choice"><input type="checkbox" data-radio="${section}.${key}" value="${option}" ${value === option ? "checked" : ""}><span>${option}</span></label>`).join("")}
  </div></div>`;
}

function medicalView() {
  const data = getCurrentPatient().medical;
  return `${heading("Anamnese médica")}<div class="wizard-layout">${stepList("anamnese-medica")}<section class="card form-card">
    <div class="form-card-header"><h2>Histórico de saúde</h2></div><div class="form-grid">
      ${yesNo("Possui alguma doença?","medical","doenca",data.doenca)}${yesNo("Possui alergias?","medical","alergias",data.alergias)}
      ${yesNo("Faz uso de medicamentos?","medical","medicamentos",data.medicamentos)}${yesNo("Já realizou cirurgias?","medical","cirurgias",data.cirurgias)}
      ${yesNo("Já foi internada?","medical","internacoes",data.internacoes)}${yesNo("Existe histórico familiar relevante?","medical","familia",data.familia)}
      <div class="field wide"><label>Observações médicas</label><textarea class="form-control" data-field="medical.observations">${esc(data.observations)}</textarea></div>
    </div><div class="form-footer"><button class="btn btn-outline" data-view="identificacao">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="anamnese-odontologica">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function dentalAnamnesisView() {
  const data = getCurrentPatient().dental;
  return `${heading("Anamnese odontológica")}<div class="wizard-layout">${stepList("anamnese-odontologica")}<section class="card form-card">
    <div class="form-card-header"><h2>Histórico odontológico</h2></div><div class="form-grid">
      ${yesNo("Já realizou consultas anteriores?","dental","consultas",data.consultas)}${yesNo("Relata dor ou sensibilidade?","dental","dor",data.dor)}
      ${yesNo("Já recebeu tratamento dentário?","dental","tratamentos",data.tratamentos)}${yesNo("Tem medo de dentista?","dental","medo",data.medo)}
      ${yesNo("Sente sensibilidade a alimentos?","dental","sensibilidade",data.sensibilidade)}${yesNo("Possui sangramento gengival?","dental","sangramento",data.sangramento)}
      <div class="field wide"><label>Observações odontológicas</label><textarea class="form-control" data-field="dental.observations">${esc(data.observations)}</textarea></div>
    </div><div class="form-footer"><button class="btn btn-outline" data-view="anamnese-medica">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="habitos">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function habitsView() {
  const data = getCurrentPatient().habits;
  const habits = ["Chupeta","Mamadeira","Sucção digital","Bruxismo","Respiração bucal","Hábitos alimentares","Higiene oral","Uso de flúor"];
  return `${heading("Hábitos")}<div class="wizard-layout">${stepList("habitos")}<section class="card form-card">
    <div class="form-card-header"><h2>Hábitos e autocuidado</h2></div><div class="form-grid">
      <div class="field wide"><label>Hábitos observados</label><div class="check-grid">${habits.map(h => `<label class="check-item"><input type="checkbox" data-habit="${h}" ${data.items.includes(h) ? "checked" : ""}> ${h}</label>`).join("")}</div></div>
      <div class="field"><label>Escovação diária</label><select class="form-control" data-field="habits.brushing"><option ${data.brushing === "3 vezes ao dia" ? "selected" : ""}>3 vezes ao dia</option><option ${data.brushing === "2 vezes ao dia" ? "selected" : ""}>2 vezes ao dia</option><option ${data.brushing === "1 vez ao dia" ? "selected" : ""}>1 vez ao dia</option></select></div>
      <div class="field"><label>Auxílio na higiene</label><select class="form-control" data-field="habits.assistance"><option ${data.assistance === "Responsável auxilia" ? "selected" : ""}>Responsável auxilia</option><option ${data.assistance === "A criança faz sozinha" ? "selected" : ""}>A criança faz sozinha</option></select></div>
      <div class="field wide"><label>Observações sobre hábitos</label><textarea class="form-control" data-field="habits.observations">${esc(data.observations)}</textarea></div>
    </div><div class="form-footer"><button class="btn btn-outline" data-view="anamnese-odontologica">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="exame">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function examView() {
  const data = getCurrentPatient().exam;
  return `${heading("Exame clínico")}<div class="wizard-layout">${stepList("exame")}<section class="card form-card">
    <div class="form-card-header"><h2>Avaliação clínica</h2></div><div class="form-grid">
      ${["Avaliação facial","Tecidos moles","Gengiva","Língua","Palato","Arcos dentários"].map((label,i) => {
        const key = ["facial","tecidos","gengiva","lingua","palato","arcos"][i];
        return `<div class="field"><label>${label}</label><select class="form-control" data-field="exam.${key}"><option ${data[key] === "Sem alterações" || !data[key] ? "selected" : ""}>Sem alterações</option><option ${data[key] === "Alteração observada" ? "selected" : ""}>Alteração observada</option><option ${data[key] === "Necessita acompanhamento" ? "selected" : ""}>Necessita acompanhamento</option></select></div>`;
      }).join("")}
      <div class="field wide"><label>Observações do exame</label><textarea class="form-control" data-field="exam.observations">${esc(data.observations)}</textarea></div>
    </div><div class="form-footer"><button class="btn btn-outline" data-view="habitos">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="odontograma">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function odontogramView() {
  const data = getCurrentPatient().odontogram;
  const tooth = n => {
    const status = data[n];
    const klass = status === "Cariado" ? "cariado" : status === "Restaurado" ? "restaurado" : status === "Ausente" ? "ausente" : "";
    return `<button class="tooth ${klass}" data-tooth="${n}">${n}</button>`;
  };
  const quadrant = (title, teeth) => `
    <div class="tooth-quadrant">
      <span class="quadrant-title">${title}</span>
      <div class="tooth-set">${teeth.map(tooth).join("")}</div>
    </div>`;
  return `${heading("Odontograma")}<div class="wizard-layout">${stepList("odontograma")}<section class="card form-card">
    <div class="form-card-header"><h2>Mapeamento dental</h2><span class="status pending">Em edição</span></div>
    <div class="dental-statuses">${["Hígido","Cariado","Restaurado","Ausente"].map(s => `<button class="status-chip ${dentalStatus === s ? "active" : ""}" data-status="${s}">${s}</button>`).join("")}</div>
    <div class="odontogram-panel">
      <div class="odontogram-chart">
        <div class="jaw-label">Maxilar superior</div>
        <div class="jaw-row">
          ${quadrant("Superior direito", ["55", "54", "53", "52", "51"])}
          ${quadrant("Superior esquerdo", ["61", "62", "63", "64", "65"])}
        </div>
        <div class="midline-label">Linha média</div>
        <div class="jaw-label">Mandíbula inferior</div>
        <div class="jaw-row">
          ${quadrant("Inferior esquerdo", ["71", "72", "73", "74", "75"])}
          ${quadrant("Inferior direito", ["85", "84", "83", "82", "81"])}
        </div>
      </div>
      <aside class="legend"><strong>Legenda</strong><div class="legend-item"><span class="legend-dot"></span> Hígido</div><div class="legend-item"><span class="legend-dot cariado"></span> Cariado</div><div class="legend-item"><span class="legend-dot restaurado"></span> Restaurado</div><div class="legend-item"><span class="legend-dot ausente"></span> Ausente</div></aside>
    </div>
    <div class="form-footer"><button class="btn btn-outline" data-view="exame">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="imagens">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function imagesView() {
  const images = getCurrentPatient().images || [];
  const imageName = image => typeof image === "string" ? image : image.name;
  return `${heading("Exames de imagem")}<div class="wizard-layout">${stepList("imagens")}<section class="card form-card">
    <div class="form-card-header"><h2>Imagens radiográficas</h2></div>
    <label class="upload-zone"><input type="file" id="imageFiles" accept="image/*,.pdf" multiple hidden><div>${icon("cloud-upload")}<strong>Clique para enviar exames</strong><span>PNG, JPG ou PDF — até 10 MB por arquivo</span></div></label>
    <div class="image-types">${images.length ? images.map((image,i) => `<div class="image-type">${icon("file-image")}<div><strong>${esc(imageName(image))}</strong><span>Arquivo armazenado com acesso privado</span></div>${image.path ? `<button class="table-action" data-download-image="${i}">Abrir</button>` : ""}<button class="table-action" data-remove-image="${i}">Remover</button></div>`).join("") : `<div class="image-type">${icon("scan")}<div><strong>Sem arquivos anexados</strong><span>Envie panorâmica, cefalométrica ou periapical</span></div></div>`}</div>
    <div class="form-footer"><button class="btn btn-outline" data-view="odontograma">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="plano">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function planView() {
  const patient = getCurrentPatient();
  const procedures = patient.procedures;
  const rows = procedures.map((p,i) => `<tr><td>${esc(p.procedure)}</td><td>${esc(p.tooth)}</td><td>${esc(p.date)}</td><td><button class="status ${p.status === "Concluído" ? "complete" : "pending"} data-procedure-status="${i}" style="border:0">${esc(p.status)}</button></td></tr>`).join("");
  return `${heading("Plano de tratamento")}<div class="wizard-layout">${stepList("plano")}<section class="card form-card">
    <div class="form-card-header"><h2>Procedimentos planejados</h2></div>
    <div class="form-grid three" style="margin-bottom:16px">
      <div class="field"><label>Procedimento</label><input class="form-control" id="procedureName" placeholder="Ex.: Restauração"></div>
      <div class="field"><label>Dente</label><input class="form-control" id="procedureTooth" placeholder="Ex.: 54"></div>
      <div class="field"><label>Data</label><input class="form-control" id="procedureDate" type="date" value="${new Date().toISOString().slice(0,10)}"></div>
    </div>
    <button class="btn btn-secondary" id="addProcedure">${icon("plus")} Adicionar procedimento</button>
    <table class="patient-table" style="margin-top:16px"><thead><tr><th>Procedimento</th><th>Dente</th><th>Data</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="form-footer"><button class="btn btn-outline" data-view="imagens">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-next="aprovacao">Continuar ${icon("arrow-right")}</button></div>
  </section></div>`;
}

function approvalView() {
  const patient = getCurrentPatient();
  const data = patient.approval;
  if (currentRole === "Aluno" && currentUserName) data.student = currentUserName;
  const canRequestApproval = !["Aguardando aprovação", "Aprovado"].includes(patient.status);
  return `${heading("Aprovação")}<div class="wizard-layout">${stepList("aprovacao")}<section class="card form-card">
    <div class="form-card-header"><h2>Identificação do aluno</h2><span class="status ${data.status === "Aprovado" ? "complete" : "pending"}">${esc(data.status)}</span></div>
    <label class="field-label">Assinatura do aluno</label>
    <div class="signature-box">${icon("pen-line")} Assinatura digital registrada</div>
    <div class="field" style="margin-top:12px"><input class="form-control" data-field="approval.student" value="${esc(data.student)}"></div>
    ${patient.status === "Aprovado" && patient.reviewGrade !== null ? `<div class="review-feedback"><strong>Nota do professor: ${esc(patient.reviewGrade)} / 10</strong><span>Aprovado por ${esc(patient.reviewedBy || data.professor || "Professor")}</span></div>` : ""}
    <div class="field" style="margin-top:18px"><label><input type="checkbox" id="consentCheck" ${data.consent ? "checked" : ""}> Confirmo que obtive o consentimento do responsável e que os dados serão tratados conforme a LGPD.</label></div>
    <div class="form-footer"><button class="btn btn-outline" data-view="plano">${icon("arrow-left")} Voltar</button>${canRequestApproval ? `<button class="btn btn-primary" id="requestApproval">${icon("badge-check")} ${patient.status === "Devolvido para edição" ? "Reenviar para avaliação" : "Solicitar aprovação"}</button>` : ""}
  </section></div>`;
}

function historyView() {
  const patient = getCurrentPatient();
  const patientHistory = patient.history || [];
  const patientsList = patients.map(p => `
    <tr><td><div class="patient-name"><div class="patient-avatar">${esc((p.identification.name || "NP").split(" ").map(n => n[0]).join("").slice(0,2))}</div>${esc(p.identification.name || "Novo paciente")}</div></td>
    <td>${esc(calculateAge(p.identification.birthDate) || "—")}</td><td>${esc(p.last)}</td><td><span class="status ${p.status === "Aprovado" ? "complete" : "pending"}">${esc(p.status)}</span></td><td><button class="table-action" data-open="${p.id}">Abrir</button></td></tr>`).join("");
  const timeline = patientHistory.map(h => `<div class="timeline-item"><strong>${esc(h.title)} — ${esc(h.date)}</strong><span>${esc(h.description)}</span></div>`).join("");
  return `${heading("Histórico")}<div class="wizard-layout">${stepList("historico")}<div>
    <section class="card" style="margin-bottom:16px"><div class="card-header"><h2>Pacientes cadastrados</h2><button class="btn btn-secondary" id="newPatientHistory">${icon("plus")} Novo paciente</button></div><table class="patient-table"><thead><tr><th>Paciente</th><th>Idade</th><th>Última consulta</th><th>Status</th><th></th></tr></thead><tbody>${patientsList}</tbody></table></section>
    <section class="card"><div class="card-header"><h2>Consultas de ${esc(patient.identification.name || "Novo paciente")}</h2></div><div class="timeline">${timeline || `<div class="timeline-item"><strong>Nenhuma consulta registrada</strong><span>O histórico aparecerá aqui ao adicionar atendimentos.</span></div>`}</div><div class="form-footer" style="padding:18px"><button class="btn btn-outline" data-view="dashboard">${icon("arrow-left")} Voltar</button><button class="btn btn-primary" data-view="pdf">${icon("file-text")} Visualizar PDF</button></div></section>
  </div></div>`;
}

function pdfView() {
  const patient = getCurrentPatient();
  const identification = patient.identification || {};
  const medical = patient.medical || {};
  const dental = patient.dental || {};
  const habits = patient.habits || {};
  const exam = patient.exam || {};
  const approval = patient.approval || {};
  const value = item => esc(item === undefined || item === null || item === "" ? "Não informado" : item);
  const field = (label, item) => `<div class="pdf-field"><dt>${esc(label)}</dt><dd>${value(item)}</dd></div>`;
  const section = (title, fields) => `<section class="pdf-section"><h3>${esc(title)}</h3><dl class="pdf-grid">${fields.join("")}</dl></section>`;
  const date = item => item ? item.split("-").reverse().join("/") : "";
  const procedures = Array.isArray(patient.procedures) ? patient.procedures : [];
  const procedureRows = procedures.map(item => `<tr><td>${value(item.procedure)}</td><td>${value(item.tooth)}</td><td>${value(item.date)}</td><td>${value(item.status)}</td></tr>`).join("");
  const odontogramEntries = Object.entries(patient.odontogram || {})
    .sort(([toothA], [toothB]) => Number(toothA) - Number(toothB));
  const odontogramText = odontogramEntries.length
    ? odontogramEntries.map(([tooth, status]) => `Dente ${tooth}: ${status}`).join("; ")
    : "Nenhuma alteração marcada";
  const images = Array.isArray(patient.images) ? patient.images : [];
  const history = Array.isArray(patient.history) ? patient.history : [];
  const habitItems = Array.isArray(habits.items) ? habits.items : [];
  const historyRows = history.map(item => `<li><strong>${value(item.date)} — ${value(item.title)}</strong><br>${value(item.description)}</li>`).join("");

  return `${heading("Prontuário em PDF")}<div class="wizard-layout">${stepList("pdf")}<section class="card form-card">
    <div class="form-card-header"><h2>Visualização do prontuário</h2><button class="btn btn-primary" id="printPdf">${icon("printer")} Gerar / imprimir</button></div>
    <article class="card pdf-document" id="printArea">
      <header class="pdf-header"><strong>DENTINHO TECH</strong><span>Prontuário odontológico infantil</span><small>Emitido em ${esc(new Date().toLocaleString("pt-BR"))}</small></header>
      ${section("Identificação do paciente", [
        field("Nome completo", identification.name),
        field("Data de nascimento", date(identification.birthDate)),
        field("Idade", calculateAge(identification.birthDate)),
        field("Sexo", identification.sex),
        field("Telefone", identification.phone),
        field("Endereço", identification.address),
        field("Responsável legal", identification.responsible),
        field("CPF do responsável", identification.responsibleCpf)
      ])}
      ${section("Anamnese médica", [
        field("Possui alguma doença?", medical.doenca),
        field("Possui alergias?", medical.alergias),
        field("Faz uso de medicamentos?", medical.medicamentos),
        field("Já realizou cirurgias?", medical.cirurgias),
        field("Já foi internada?", medical.internacoes),
        field("Histórico familiar relevante?", medical.familia),
        field("Observações médicas", medical.observations)
      ])}
      ${section("Anamnese odontológica", [
        field("Já realizou consultas anteriores?", dental.consultas),
        field("Relata dor ou sensibilidade?", dental.dor),
        field("Já recebeu tratamento dentário?", dental.tratamentos),
        field("Tem medo de dentista?", dental.medo),
        field("Sensibilidade a alimentos?", dental.sensibilidade),
        field("Sangramento gengival?", dental.sangramento),
        field("Observações odontológicas", dental.observations)
      ])}
      ${section("Hábitos e higiene oral", [
        field("Hábitos observados", habitItems.length ? habitItems.join(", ") : "Nenhum hábito registrado"),
        field("Frequência de escovação", habits.brushing),
        field("Auxílio na higiene", habits.assistance),
        field("Observações sobre hábitos", habits.observations)
      ])}
      ${section("Exame clínico", [
        field("Avaliação facial", exam.facial || "Sem alterações"),
        field("Tecidos moles", exam.tecidos || "Sem alterações"),
        field("Gengiva", exam.gengiva || "Sem alterações"),
        field("Língua", exam.lingua || "Sem alterações"),
        field("Palato", exam.palato || "Sem alterações"),
        field("Arcos dentários", exam.arcos || "Sem alterações"),
        field("Observações do exame", exam.observations)
      ])}
      <section class="pdf-section"><h3>Odontograma</h3><p>${esc(odontogramText)}</p></section>
      <section class="pdf-section"><h3>Radiografias e exames de imagem</h3>${images.length
        ? `<div class="pdf-image-grid">${images.map((image, index) => `
            <figure class="pdf-image-card">
              <strong>${value(typeof image === "string" ? image : image.name)}</strong>
              ${typeof image === "object" && image.path
                ? `<div class="pdf-image-preview" data-pdf-image="${index}">Carregando imagem...</div>`
                : `<p>Arquivo armazenado apenas como referência.</p>`}
            </figure>`).join("")}</div>`
        : "<p>Nenhum arquivo de imagem registrado.</p>"}</section>
      <section class="pdf-section"><h3>Plano de tratamento</h3><table class="pdf-table">
        <thead><tr><th>Procedimento</th><th>Dente</th><th>Data</th><th>Status</th></tr></thead>
        <tbody>${procedureRows || `<tr><td colspan="4">Nenhum procedimento registrado.</td></tr>`}</tbody>
      </table></section>
      ${section("Consentimento e aprovação", [
        field("Consentimento do responsável", approval.consent ? "Confirmado" : "Não confirmado"),
        field("Status de aprovação", approval.status),
        field("Aluno responsável", approval.student),
        field("Professor responsável", patient.reviewedBy || approval.professor),
        field("Nota do aluno", patient.reviewGrade === null ? "" : `${patient.reviewGrade} / 10`),
        field("Justificativa da devolução", patient.reviewComment)
      ])}
      <section class="pdf-section"><h3>Histórico do prontuário</h3>${historyRows
        ? `<ul>${historyRows}</ul>`
        : "<p>Nenhum evento registrado.</p>"}</section>
      ${section("Situação do prontuário", [
        field("Status atual", patient.status),
        field("Última atualização", patient.last)
      ])}
    </article><div class="form-footer"><button class="btn btn-outline" data-view="historico">${icon("arrow-left")} Voltar</button></div>
  </section></div>`;
}

function setNestedValue(object, path, value) {
  const parts = path.split(".");
  let target = object;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!target[parts[i]]) target[parts[i]] = {};
    target = target[parts[i]];
  }
  target[parts[parts.length - 1]] = value;
}

async function newPatient() {
  if (currentRole !== "Aluno") {
    showToast("Somente alunos podem cadastrar prontuários.");
    return;
  }

  const patient = defaultPatient();
  patient.status = "Em análise";
  patient.history = [];
  patients.unshift(patient);
  currentPatientId = patient.id;
  if (!(await savePatients(patient))) {
    patients = patients.filter(item => item.id !== patient.id);
    currentPatientId = patients[0]?.id || null;
    return;
  }
  currentView = "identificacao";
  render();
  showToast("Novo paciente cadastrado");
}

function render() {
  if (currentView === "login") {
    loginView();
    return;
  }

  let content = "";
  if (isSecretaryPortal) {
    if (currentRole !== "Secretario") {
      currentView = "login";
      loginView();
      return;
    }
    currentView = "secretaria-aprovacao";
    content = secretariaApprovalView();
  }
  else if (currentRole === "SuperAdmin") {
    if (currentView === "superadmin-schools") {
      content = superAdminSchoolsView();
    } else {
      currentView = "superadmin-accounts";
      content = superAdminAccountsView();
    }
  }
  else if (currentView === "dashboard") content = dashboardView();
  else if (currentView === "professor-aprovacao") content = professorApprovalView();
  else if (currentView === "secretaria-aprovacao") content = secretariaApprovalView();
  else if (currentView === "identificacao") content = identificationView();
  else if (currentView === "anamnese-medica") content = medicalView();
  else if (currentView === "anamnese-odontologica") content = dentalAnamnesisView();
  else if (currentView === "habitos") content = habitsView();
  else if (currentView === "exame") content = examView();
  else if (currentView === "odontograma") content = odontogramView();
  else if (currentView === "imagens") content = imagesView();
  else if (currentView === "plano") content = planView();
  else if (currentView === "aprovacao") content = approvalView();
  else if (currentView === "historico") content = historyView();
  else if (currentView === "pdf") content = pdfView();

  shell(content);
  bindEvents();
  initIcons();
}

async function loadPdfImages() {
  if (currentView !== "pdf" || currentRole === "Professor" && !supabaseClient) return;
  const patient = getCurrentPatient();
  if (!patient || !Array.isArray(patient.images)) return;

  for (const preview of document.querySelectorAll("[data-pdf-image]")) {
    const index = Number(preview.dataset.pdfImage);
    const image = patient.images[index];
    if (!image?.path) continue;

    const { data, error } = await supabaseClient.storage
      .from("radiografia")
      .createSignedUrl(image.path, 300);

    if (error || !data?.signedUrl) {
      preview.textContent = "Não foi possível carregar esta imagem.";
      continue;
    }

    preview.innerHTML = `<img src="${esc(data.signedUrl)}" alt="${esc(image.name || "Radiografia")}">`;
  }
}

function bindEvents() {
  document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => {
    currentView = button.dataset.view;
    render();
  }));

  document.getElementById("refreshAdmin")?.addEventListener("click", async () => {
    const result = await loadAdminData();
    if (!result.ok) {
      showToast(`Erro ao atualizar o painel: ${result.error}`);
      return;
    }
    render();
  });

  document.querySelectorAll("[data-admin-save]").forEach(button => button.addEventListener("click", async () => {
    const accountId = button.dataset.adminSave;
    const role = document.querySelector(`[data-admin-role="${accountId}"]`)?.value;
    const accountStatus = document.querySelector(`[data-admin-status="${accountId}"]`)?.value;
    const schoolId = document.querySelector(`[data-admin-school="${accountId}"]`)?.value || null;

    if (!role || !accountStatus) {
      showToast("Não foi possível ler o papel ou o status selecionado.");
      return;
    }
    if (role === "Secretario" && !schoolId) {
      showToast("Atribua uma escola ao secretário/diretor.");
      return;
    }

    button.disabled = true;
    const { error } = await supabaseClient
      .from("profiles")
      .update({ role, account_status: accountStatus, school_id: schoolId })
      .eq("id", accountId);
    if (error) {
      button.disabled = false;
      showToast(`Erro ao atualizar a conta: ${error.message}`);
      return;
    }

    const result = await loadAdminData();
    if (!result.ok) {
      showToast(`Conta atualizada, mas houve um erro ao recarregar os dados: ${result.error}`);
      return;
    }
    render();
    showToast("Conta atualizada.");
  }));

  document.querySelectorAll("[data-admin-delete]").forEach(button => button.addEventListener("click", async () => {
    const accountId = button.dataset.adminDelete;
    const profile = adminProfiles.find(item => item.id === accountId);
    if (!profile || profile.id === currentUserId) {
      showToast("Esta conta não pode ser excluída.");
      return;
    }

    const accountName = profile.full_name || "Sem nome";
    if (!window.confirm(`Excluir permanentemente a conta de "${accountName}"? Os prontuários e anexos associados também serão excluídos.`)) {
      return;
    }

    button.disabled = true;
    const { error } = await supabaseClient.rpc("delete_user_account", {
      account_id: accountId
    });
    if (error) {
      button.disabled = false;
      showToast(`Erro ao excluir a conta: ${error.message}`);
      return;
    }

    let cleanupError = null;
    try {
      const paths = await listUserImagePaths(accountId);
      for (let index = 0; index < paths.length; index += 100) {
        const { error: removeError } = await supabaseClient.storage
          .from("radiografia")
          .remove(paths.slice(index, index + 100));
        if (removeError) throw removeError;
      }
    } catch (error) {
      cleanupError = error;
    }

    const result = await loadAdminData();
    if (!result.ok) {
      showToast(`Conta excluída, mas houve um erro ao atualizar a lista: ${result.error}`);
      return;
    }
    render();
    showToast(cleanupError
      ? `Conta excluída, mas alguns anexos não puderam ser removidos: ${cleanupError.message}`
      : "Conta, prontuários e anexos excluídos.");
  }));

  document.getElementById("createSchoolForm")?.addEventListener("submit", async event => {
    event.preventDefault();
    const name = document.getElementById("newSchoolName").value.trim();
    if (!name) {
      showToast("Informe o nome da escola.");
      return;
    }

    const { error } = await supabaseClient.from("schools").insert({ name });
    if (error) {
      showToast(`Erro ao cadastrar a escola: ${error.message}`);
      return;
    }

    const result = await loadAdminData();
    if (!result.ok) {
      showToast(`Escola cadastrada, mas houve um erro ao atualizar a lista: ${result.error}`);
      return;
    }
    render();
    showToast("Escola cadastrada.");
  });

  document.querySelectorAll("[data-toggle-school]").forEach(button => button.addEventListener("click", async () => {
    const school = adminSchools.find(item => item.id === button.dataset.toggleSchool);
    if (!school) {
      showToast("Escola não encontrada na lista.");
      return;
    }

    const { error } = await supabaseClient
      .from("schools")
      .update({ active: !school.active })
      .eq("id", school.id);
    if (error) {
      showToast(`Erro ao alterar a escola: ${error.message}`);
      return;
    }

    const result = await loadAdminData();
    if (!result.ok) {
      showToast(`Escola atualizada, mas houve um erro ao recarregar a lista: ${result.error}`);
      return;
    }
    render();
    showToast("Status da escola atualizado.");
  }));

  document.querySelectorAll("[data-approve-account]").forEach(button => button.addEventListener("click", async () => {
    const accountId = button.dataset.approveAccount;
    const roleSelect = document.querySelector(`[data-account-role="${accountId}"]`);
    const role = roleSelect?.value || "Aluno";
    const { error } = await supabaseClient.rpc("review_user_account", {
      account_id: accountId,
      approved_role: role,
      approved: true
    });
    if (error) {
      showToast(`Erro ao aprovar cadastro: ${error.message}`);
      return;
    }
    await loadPendingAccounts();
    render();
    showToast("Cadastro aprovado");
  }));

  document.querySelectorAll("[data-reject-account]").forEach(button => button.addEventListener("click", async () => {
    const accountId = button.dataset.rejectAccount;
    const { error } = await supabaseClient.rpc("review_user_account", {
      account_id: accountId,
      approved_role: "Aluno",
      approved: false
    });
    if (error) {
      showToast(`Erro ao rejeitar cadastro: ${error.message}`);
      return;
    }
    await loadPendingAccounts();
    render();
    showToast("Cadastro rejeitado");
  }));

  document.querySelectorAll("[data-next]").forEach(button => button.addEventListener("click", () => {
    currentView = button.dataset.next;
    render();
  }));

  document.querySelectorAll("[data-open]").forEach(button => button.addEventListener("click", () => {
    currentPatientId = button.dataset.open;
    currentView = "identificacao";
    render();
  }));

  document.querySelectorAll("[data-review]").forEach(button => button.addEventListener("click", () => {
    currentPatientId = button.dataset.review;
    currentView = "professor-aprovacao";
    render();
  }));

  document.getElementById("newPatient")?.addEventListener("click", newPatient);
  document.getElementById("newPatientHistory")?.addEventListener("click", newPatient);

  document.getElementById("logout")?.addEventListener("click", async () => {
    const { error } = await supabaseClient.auth.signOut();
    if (error) {
      showToast(`Erro ao sair: ${error.message}`);
      return;
    }
    currentUserId = null;
    currentUserName = "";
    currentRole = "Aluno";
    currentPatientId = null;
    patients = [];
    pendingAccounts = [];
    adminProfiles = [];
    adminSchools = [];
    currentView = "login";
    render();
  });

  document.getElementById("mobileMenu")?.addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("open");
  });

  document.getElementById("notifications")?.addEventListener("click", () => showToast("Nenhuma notificação nova"));

  document.querySelectorAll("[data-field]").forEach(input => {
    const updateField = () => {
      const patient = getCurrentPatient();
      setNestedValue(patient, input.dataset.field, input.value);
      if (input.dataset.field === "identification.name") {
        patient.last = new Date().toLocaleDateString("pt-BR");
        const headingName = document.querySelector(".page-heading p");
        if (headingName) headingName.textContent = `Paciente: ${input.value || "Novo paciente"}`;
      }
    };
    input.addEventListener("input", updateField);
    input.addEventListener("change", async () => {
      updateField();
      await savePatients();
    });
  });

  document.querySelectorAll("[data-radio]").forEach(radio => {
    radio.addEventListener("change", async () => {
      const patient = getCurrentPatient();
      const [section, key] = radio.dataset.radio.split(".");

      if (!radio.checked) {
        setNestedValue(patient, `${section}.${key}`, "");
        await savePatients();
        return;
      }

      document.querySelectorAll(`[data-radio="${radio.dataset.radio}"]`).forEach(option => {
        if (option !== radio) option.checked = false;
      });
      setNestedValue(patient, `${section}.${key}`, radio.value);
      await savePatients();
    });
  });

  document.querySelectorAll("[data-habit]").forEach(check => check.addEventListener("change", async () => {
    const patient = getCurrentPatient();
    patient.habits.items = [...document.querySelectorAll("[data-habit]:checked")].map(item => item.dataset.habit);
    await savePatients();
  }));

  const birthDate = document.getElementById("birthDate");
  const age = document.getElementById("patientAge");
  if (birthDate && age) {
    const updateAge = () => { age.value = calculateAge(birthDate.value); };
    birthDate.addEventListener("change", updateAge);
    birthDate.addEventListener("input", updateAge);
  }

  document.querySelectorAll("[data-status]").forEach(button => button.addEventListener("click", () => {
    dentalStatus = button.dataset.status;
    render();
  }));

  document.querySelectorAll("[data-tooth]").forEach(button => button.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const tooth = button.dataset.tooth;
    if (dentalStatus === "Hígido") delete patient.odontogram[tooth];
    else patient.odontogram[tooth] = dentalStatus;
    await savePatients();
    render();
  }));

  document.getElementById("imageFiles")?.addEventListener("change", async event => {
    const patient = getCurrentPatient();
    const files = [...event.target.files];
    const selected = files.filter(file => file.size <= 10 * 1024 * 1024);
    if (!selected.length) {
      showToast(files.length ? "Cada arquivo deve ter no máximo 10 MB." : "Selecione ao menos um arquivo.");
      return;
    }

    const uploaded = [];
    for (const file of selected) {
      const safeName = file.name.replace(/[^\w.-]/g, "_");
      const path = `${currentUserId}/${patient.id}/${crypto.randomUUID()}-${safeName}`;
      const { error } = await supabaseClient.storage
        .from("radiografia")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (error) {
        if (uploaded.length) {
          const { error: cleanupError } = await supabaseClient.storage
            .from("radiografia")
            .remove(uploaded.map(image => image.path));
          if (cleanupError) showToast(`Falha ao limpar arquivos incompletos: ${cleanupError.message}`);
        }
        showToast(`Erro ao enviar ${file.name}: ${error.message}`);
        return;
      }
      uploaded.push({ name: file.name, path });
    }

    patient.images = [...patient.images, ...uploaded];
    if (!(await savePatients(patient))) {
      patient.images = patient.images.filter(image => !uploaded.includes(image));
      const { error } = await supabaseClient.storage
        .from("radiografia")
        .remove(uploaded.map(image => image.path));
      if (error) showToast(`Falha ao limpar arquivos não salvos: ${error.message}`);
      return;
    }

    showToast(`${uploaded.length} arquivo(s) enviado(s) para o Supabase.`);
    if (files.length > selected.length) showToast("Alguns arquivos foram ignorados por excederem 10 MB.");
    render();
  });

  document.querySelectorAll("[data-download-image]").forEach(button => button.addEventListener("click", async () => {
    const image = getCurrentPatient().images[Number(button.dataset.downloadImage)];
    const { data, error } = await supabaseClient.storage
      .from("radiografia")
      .createSignedUrl(image.path, 60);
    if (error) {
      showToast(`Erro ao abrir o anexo: ${error.message}`);
      return;
    }
    const opened = window.open(data.signedUrl, "_blank", "noopener,noreferrer");
    if (!opened) showToast("Permita janelas pop-up para abrir o anexo.");
  }));

  document.querySelectorAll("[data-remove-image]").forEach(button => button.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const index = Number(button.dataset.removeImage);
    const [image] = patient.images.splice(index, 1);
    if (!(await savePatients(patient))) {
      patient.images.splice(index, 0, image);
      return;
    }
    if (image?.path) {
      const { error } = await supabaseClient.storage.from("radiografia").remove([image.path]);
      if (error) {
        showToast(`Registro removido, mas o arquivo não pôde ser excluído: ${error.message}`);
      }
    }
    render();
  }));

  document.getElementById("addProcedure")?.addEventListener("click", async () => {
    const name = document.getElementById("procedureName").value.trim();
    if (!name) {
      showToast("Informe o procedimento");
      return;
    }
    const tooth = document.getElementById("procedureTooth").value.trim() || "—";
    const dateInput = document.getElementById("procedureDate").value;
    const date = dateInput ? dateInput.split("-").reverse().join("/") : new Date().toLocaleDateString("pt-BR");
    const patient = getCurrentPatient();
    patient.procedures.push({ procedure: name, tooth, date, status: "Planejado" });
    if (!(await savePatients(patient))) {
      patient.procedures.pop();
      return;
    }
    showToast("Procedimento adicionado");
    render();
  });

  document.querySelectorAll("[data-procedure-status]").forEach(button => button.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const procedure = patient.procedures[Number(button.dataset.procedureStatus)];
    const previousStatus = procedure.status;
    procedure.status = procedure.status === "Concluído" ? "Planejado" : "Concluído";
    if (!(await savePatients(patient))) {
      procedure.status = previousStatus;
      return;
    }
    render();
  }));

  document.getElementById("consentCheck")?.addEventListener("change", async event => {
    const patient = getCurrentPatient();
    const previousConsent = patient.approval.consent;
    patient.approval.consent = event.target.checked;
    if (!(await savePatients(patient))) {
      patient.approval.consent = previousConsent;
      event.target.checked = previousConsent;
    }
  });

  document.getElementById("requestApproval")?.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    if (!patient.identification.name) {
      showToast("Cadastre o nome do paciente primeiro");
      return;
    }
    if (!patient.approval.consent) {
      showToast("Confirme o consentimento do responsável");
      return;
    }
    const previous = {
      status: patient.status,
      approval: { ...patient.approval },
      history: [...patient.history],
      reviewGrade: patient.reviewGrade,
      reviewComment: patient.reviewComment,
      reviewedBy: patient.reviewedBy
    };
    patient.status = "Aguardando aprovação";
    patient.approval.status = "Solicitação enviada";
    patient.approval.professor = "";
    patient.approval.student = currentUserName || patient.approval.student;
    patient.reviewGrade = null;
    patient.reviewComment = "";
    patient.reviewedBy = "";
    patient.history.unshift({ date: new Date().toLocaleDateString("pt-BR"), title: "Solicitação de aprovação", description: "Aguardando aprovação do professor" });
    if (!(await savePatients(patient))) {
      patient.status = previous.status;
      patient.approval = previous.approval;
      patient.history = previous.history;
      patient.reviewGrade = previous.reviewGrade;
      patient.reviewComment = previous.reviewComment;
      patient.reviewedBy = previous.reviewedBy;
      return;
    }
    showToast("Solicitação enviada ao professor");
    render();
  });

  document.getElementById("approvePatient")?.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const signature = document.getElementById("professorSignature");
    const professor = signature?.value.trim();
    const gradeInput = document.getElementById("studentGrade");
    const grade = gradeInput?.value.trim();
    if (!professor) {
      showToast("Informe o nome da assinatura do professor");
      return;
    }
    if (!grade || !Number.isFinite(Number(grade)) || Number(grade) < 0 || Number(grade) > 10) {
      showToast("Informe uma nota válida entre 0 e 10");
      return;
    }
    const { error } = await supabaseClient.rpc("approve_patient_record", {
      record_id: patient.id,
      professor_name: professor,
      student_grade: Number(grade)
    });
    if (error) {
      showToast(`Erro ao aprovar prontuário: ${error.message}`);
      return;
    }
    const result = await loadPatients();
    if (!result.ok) {
      showToast(`Prontuário aprovado, mas não foi possível atualizar a tela: ${result.error}`);
      return;
    }
    showToast("Prontuário aprovado pelo professor");
    render();
  });

  document.getElementById("returnPatient")?.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const reason = document.getElementById("returnReason")?.value.trim() || "";
    if (!reason) {
      showToast("Informe a justificativa para devolver o prontuário");
      return;
    }
    if (reason.length > 2000) {
      showToast("A justificativa deve ter no máximo 2000 caracteres");
      return;
    }
    const { error } = await supabaseClient.rpc("return_patient_record", {
      record_id: patient.id,
      return_reason: reason
    });
    if (error) {
      showToast(`Erro ao devolver prontuário: ${error.message}`);
      return;
    }
    const result = await loadPatients();
    if (!result.ok) {
      showToast(`Prontuário devolvido, mas não foi possível atualizar a tela: ${result.error}`);
      return;
    }
    showToast("Prontuário devolvido ao aluno para edição");
    render();
  });

  document.getElementById("saveBtn")?.addEventListener("click", async () => {
    const patient = getCurrentPatient();
    const nameInput = document.getElementById("patientName");
    if (nameInput) patient.identification.name = nameInput.value.trim();
    patient.last = new Date().toLocaleDateString("pt-BR");
    if (await savePatients(patient)) showToast("Prontuário salvo no Supabase.");
  });

  document.getElementById("printPdf")?.addEventListener("click", async () => {
    await loadPdfImages();
    window.print();
  });

  const search = document.getElementById("globalSearch");
  search?.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    const term = search.value.trim().toLowerCase();
    if (!term) return;
    const match = patients.find(p => (p.identification.name || "").toLowerCase().includes(term));
    if (match) {
      currentPatientId = match.id;
      currentView = "identificacao";
      render();
    } else {
      showToast("Nenhum paciente encontrado");
    }
  });

  if (search) {
    search.addEventListener("input", () => {
      const term = search.value.trim().toLowerCase();
      if (!term) return;
      const rows = document.querySelectorAll(".patient-table tbody tr");
      rows.forEach(row => {
        row.style.display = row.textContent.toLowerCase().includes(term) ? "" : "none";
      });
    });
  }

  if (currentView === "pdf") {
    loadPdfImages();
  }
}

async function initializeApp() {
  const authHashParams = new URLSearchParams(window.location.hash.slice(1));
  const confirmationExpired = authHashParams.get("error_code") === "otp_expired";
  if (confirmationExpired) {
    window.history.replaceState({}, document.title, window.location.pathname + window.location.search);
  }

  if (!supabaseClient) {
    render();
    showToast(confirmationExpired
      ? "O link expirou ou já foi usado. Informe seu e-mail e solicite outro link."
      : "Configure a URL e a chave anon do Supabase em supabase-config.js.");
    return;
  }

  supabaseClient.auth.onAuthStateChange(event => {
    if (event === "SIGNED_OUT") {
      stopPatientRealtimeUpdates().catch(error => {
        console.error("Não foi possível encerrar as atualizações em tempo real:", error);
      });
      currentUserId = null;
      currentUserName = "";
      currentRole = "Aluno";
      currentPatientId = null;
      patients = [];
      pendingAccounts = [];
      adminProfiles = [];
      adminSchools = [];
      currentView = "login";
      render();
    }
  });

  const { data, error } = await supabaseClient.auth.getSession();
  if (error) {
    render();
    showToast(confirmationExpired
      ? "O link expirou ou já foi usado. Informe seu e-mail e solicite outro link."
      : `Erro ao verificar a sessão: ${error.message}`);
    return;
  }

  if (data.session) {
    await activateSession(data.session.user, isSecretaryPortal ? "Secretario" : null);
  } else {
    render();
    if (confirmationExpired) {
      showToast("O link expirou ou já foi usado. Informe seu e-mail e clique em “Reenviar confirmação de e-mail”.");
    }
  }
}

initializeApp().catch(error => {
  currentUserId = null;
  patients = [];
  currentView = "login";
  render();
  showToast(`Erro ao inicializar o Supabase: ${error.message}`);
});
