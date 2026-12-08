let currentDataMode = 'MOCK';
let currentViewMode = 'table';
let selectedConfigMode = 'MOCK';
let allLeads = [];
let selectedLeadIds = new Set();
let cachedSegments = [];
let cachedCities = [];

// Localização GPS do Usuário
let isGpsActive = false;
let userLatitude = null;
let userLongitude = null;
let selectedRadiusKm = 3;

// Pesquisa Avançada por Qualquer CNAE & Listas WhatsApp
let selectedAdvancedCnaes = [];
let cnaeSearchTimeout = null;
let savedMyWhatsappNumber = '';
let currentWhatsAppChunks = [];
let currentWhatsAppModalLeadIds = [];
let lastCnpjLookupResult = null;

document.addEventListener('DOMContentLoaded', async () => {
  if (window.lucide) window.lucide.createIcons();
  await loadConfig();
  await loadLocationsAndSegments();
  await loadLeads();
  await loadKanbanMetrics();
});

function refreshIcons() {
  if (window.lucide) {
    setTimeout(() => window.lucide.createIcons(), 50);
  }
}

// -------------------------------------------------------------
// CARREGAMENTO DINÂMICO DE CIDADES, SETORES E SEGMENTOS
// -------------------------------------------------------------
async function loadLocationsAndSegments() {
  try {
    // 1. Carrega Segmentos Comerciais e Atividades
    const segRes = await fetch('/api/segments');
    const segJson = await segRes.json();
    if (segJson.success && segJson.segments) {
      cachedSegments = segJson.segments;
      populateSegmentsDropdown(cachedSegments);
    }

    // 2. Carrega Cidades de Goiás (padrão) na Busca Rápida e na Busca Avançada
    await onUfChanged('GO');
    await onAdvUfChanged('GO');

    // 3. Carrega as 21 Seções Oficiais de CNAE do IBGE na Busca Avançada
    await loadCnaeSections();
  } catch (err) {
    console.error('Erro ao carregar localidades e segmentos:', err);
  }
}

function populateSegmentsDropdown(segments) {
  const segSelect = document.getElementById('filter-segmento');
  if (!segSelect) return;

  segSelect.innerHTML = segments
    .map((s, idx) => `<option value="${s.id}" ${idx === 0 ? 'selected' : ''}>${s.nome}</option>`)
    .join('');

  if (segments.length > 0) {
    onSegmentChanged(segments[0].id);
  }
}

function onSegmentChanged(segmentId) {
  const segment = cachedSegments.find((s) => s.id === segmentId);
  const actSelect = document.getElementById('filter-atividade');
  if (!segment || !actSelect) return;

  actSelect.innerHTML = segment.atividades
    .map((a, idx) => `<option value="${a.id}" data-cnae="${a.cnae}" data-nome="${a.nome}" ${idx === 0 ? 'selected' : ''}>${a.nome}</option>`)
    .join('');

  if (segment.atividades.length > 0) {
    onActivityChanged(segment.atividades[0].id);
  }
}

function onActivityChanged(activityId) {
  const actSelect = document.getElementById('filter-atividade');
  const selectedOpt = actSelect.options[actSelect.selectedIndex];
  if (!selectedOpt) return;

  const cnae = selectedOpt.getAttribute('data-cnae') || '4744-0/01';
  document.getElementById('filter-cnae').value = cnae;

  const cnaeIndicator = document.getElementById('current-cnae-indicator');
  if (cnaeIndicator) {
    cnaeIndicator.textContent = `CNAE ${cnae}`;
  }
}

async function onUfChanged(uf) {
  try {
    const res = await fetch(`/api/locations/cities?uf=${encodeURIComponent(uf)}`);
    const json = await res.json();
    const citySelect = document.getElementById('filter-cidade');
    if (!citySelect) return;

    if (json.success && json.cities && json.cities.length > 0) {
      cachedCities = json.cities;
      citySelect.innerHTML = json.cities
        .map((c, idx) => `<option value="${c.nome}" ${idx === 0 ? 'selected' : ''}>${c.nome}${c.uf === 'GO' && (c.nome === 'Goiânia' || c.nome === 'Aparecida de Goiânia') ? ' ⭐' : ''}</option>`)
        .join('');

      await onCityChanged(json.cities[0].nome);
    } else {
      citySelect.innerHTML = `<option value="Capital">Capital / Principal</option>`;
      await onCityChanged('Capital');
    }
  } catch (err) {
    console.error('Erro ao atualizar cidades da UF:', err);
  }
}

async function onCityChanged(cityName) {
  const uf = document.getElementById('filter-uf').value;
  const sectorSelect = document.getElementById('filter-bairro');
  const badge = document.getElementById('sectors-count-badge');
  if (!sectorSelect) return;

  sectorSelect.innerHTML = '<option value="TODOS">Carregando setores...</option>';

  try {
    const res = await fetch(`/api/locations/sectors?city=${encodeURIComponent(cityName)}&uf=${encodeURIComponent(uf)}`);
    const json = await res.json();

    if (json.success && json.sectors && json.sectors.length > 0) {
      if (badge) badge.textContent = `${json.sectors.length} setores disponíveis`;

      const options = json.sectors
        .map((s) => `<option value="${s}">${s}</option>`)
        .join('');

      sectorSelect.innerHTML = `
        <option value="TODOS" selected>Todos os Setores (${cityName})</option>
        ${options}
      `;
    } else {
      if (badge) badge.textContent = 'Cidade inteira';
      sectorSelect.innerHTML = `
        <option value="TODOS" selected>Todos os Bairros (${cityName})</option>
        <option value="Centro">Centro Comercial</option>
        <option value="Área Sul">Zona Sul</option>
        <option value="Área Norte">Zona Norte</option>
      `;
    }
  } catch (err) {
    console.error('Erro ao buscar setores da cidade:', err);
    sectorSelect.innerHTML = '<option value="TODOS">Todos os Setores (Cidade Inteira)</option>';
  }
}

// -------------------------------------------------------------
// CONFIGURAÇÕES E ALTERNÂNCIA DE MODOS
// -------------------------------------------------------------
async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    const json = await res.json();
    if (json.success && json.data) {
      currentDataMode = json.data.data_mode;
      updateModeButtonsUI(currentDataMode);
      document.getElementById('cfg-whatsapp-template').value = json.data.default_whatsapp_template || '';
      savedMyWhatsappNumber = json.data.my_whatsapp_number || '';
      if (json.data.google_places_api_key_masked) {
        document.getElementById('cfg-google-key').placeholder = `Chave configurada: ${json.data.google_places_api_key_masked}`;
      }
    }
  } catch (err) {
    console.error('Erro ao carregar configurações:', err);
  }
}

function updateModeButtonsUI(mode) {
  const modes = ['mock', 'free', 'prod'];
  modes.forEach((m) => {
    const btn = document.getElementById(`btn-mode-${m}`);
    if (btn) {
      btn.className = 'px-2.5 py-1 rounded-md transition font-medium text-slate-400 hover:text-white';
    }
  });

  const activeId = mode === 'MOCK' ? 'mock' : mode === 'FREE' ? 'free' : 'prod';
  const activeBtn = document.getElementById(`btn-mode-${activeId}`);
  if (activeBtn) {
    activeBtn.className = 'px-2.5 py-1 rounded-md transition font-bold bg-emerald-600 text-white shadow';
  }

  const indicator = document.getElementById('active-mode-label');
  if (indicator) indicator.textContent = mode;
}

async function switchDataMode(newMode) {
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data_mode: newMode }),
    });
    const json = await res.json();
    if (json.success) {
      currentDataMode = newMode;
      updateModeButtonsUI(newMode);
    }
  } catch (err) {
    alert('Erro ao alternar modo: ' + err.message);
  }
}

function openConfigModal() {
  selectedConfigMode = currentDataMode;
  selectConfigMode(currentDataMode);
  document.getElementById('modal-config').classList.remove('hidden');
}

function closeConfigModal() {
  document.getElementById('modal-config').classList.add('hidden');
}

function selectConfigMode(mode) {
  selectedConfigMode = mode;
  ['mock', 'free', 'prod'].forEach((m) => {
    const el = document.getElementById(`cfg-mode-${m}`);
    if (el) el.classList.remove('border-emerald-500', 'bg-emerald-950/30');
  });

  const active = mode === 'MOCK' ? 'mock' : mode === 'FREE' ? 'free' : 'prod';
  const el = document.getElementById(`cfg-mode-${active}`);
  if (el) el.classList.add('border-emerald-500', 'bg-emerald-950/30');
}

async function saveConfigurations() {
  const googleKey = document.getElementById('cfg-google-key').value;
  const whatsappTemplate = document.getElementById('cfg-whatsapp-template').value;

  const payload = {
    data_mode: selectedConfigMode,
    default_whatsapp_template: whatsappTemplate,
  };
  if (googleKey && googleKey.trim()) {
    payload.google_places_api_key = googleKey.trim();
  }

  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (json.success) {
      currentDataMode = selectedConfigMode;
      updateModeButtonsUI(currentDataMode);
      closeConfigModal();
      alert('Configurações salvas com sucesso!');
    }
  } catch (err) {
    alert('Erro ao salvar: ' + err.message);
  }
}

// -------------------------------------------------------------
// LOCALIZAÇÃO GPS E BUSCA AO REDOR
// -------------------------------------------------------------
function toggleGpsLocation() {
  if (isGpsActive) {
    disableGpsLocation();
    return;
  }

  if (!navigator.geolocation) {
    alert('Geolocalização não é suportada por este navegador/dispositivo.');
    return;
  }

  const btnLabel = document.getElementById('gps-btn-label');
  const btnToggle = document.getElementById('btn-gps-toggle');
  btnLabel.textContent = 'Obtendo localização GPS...';

  navigator.geolocation.getCurrentPosition(
    (position) => {
      userLatitude = position.coords.latitude;
      userLongitude = position.coords.longitude;
      isGpsActive = true;

      btnToggle.className = 'px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition border border-emerald-500 bg-emerald-600 text-white shadow-md';
      btnLabel.textContent = '📍 Localização GPS Ativa';

      const badge = document.getElementById('gps-status-badge');
      const coordsText = document.getElementById('gps-coords-text');
      const radiusContainer = document.getElementById('gps-radius-container');

      if (badge) badge.classList.remove('hidden');
      if (radiusContainer) radiusContainer.classList.remove('hidden');
      if (coordsText) coordsText.textContent = `Raio de ${selectedRadiusKm}km`;

      const searchBtnText = document.getElementById('btn-search-text');
      if (searchBtnText) searchBtnText.textContent = `Buscar Comércios a ${selectedRadiusKm}km de Mim`;

      refreshIcons();
    },
    (err) => {
      console.warn('Erro ao obter GPS:', err);
      btnLabel.textContent = 'Buscar ao Redor da Minha Localização (GPS)';
      alert('Não foi possível obter sua localização. Permita o acesso ao GPS no navegador do celular ou computador.');
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
  );
}

function disableGpsLocation() {
  isGpsActive = false;
  userLatitude = null;
  userLongitude = null;

  const btnToggle = document.getElementById('btn-gps-toggle');
  const btnLabel = document.getElementById('gps-btn-label');
  const badge = document.getElementById('gps-status-badge');
  const radiusContainer = document.getElementById('gps-radius-container');

  if (btnToggle) {
    btnToggle.className = 'px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 transition border border-emerald-500/40 bg-emerald-950/40 text-emerald-300 hover:bg-emerald-900/60 shadow';
  }
  if (btnLabel) btnLabel.textContent = 'Buscar ao Redor da Minha Localização (GPS)';
  if (badge) badge.classList.add('hidden');
  if (radiusContainer) radiusContainer.classList.add('hidden');

  const searchBtnText = document.getElementById('btn-search-text');
  if (searchBtnText) searchBtnText.textContent = 'Buscar & Enriquecer Lojistas';
  refreshIcons();
}

function selectRadius(km) {
  selectedRadiusKm = km;
  [1, 2, 3, 5, 10].forEach((r) => {
    const btn = document.getElementById(`btn-radius-${r}`);
    if (btn) {
      if (r === km) {
        btn.className = 'px-2.5 py-1 rounded text-xs font-bold bg-emerald-600 text-white shadow';
      } else {
        btn.className = 'px-2.5 py-1 rounded text-xs font-medium transition text-slate-400 hover:text-white';
      }
    }
  });

  const coordsText = document.getElementById('gps-coords-text');
  if (coordsText) coordsText.textContent = `Raio de ${selectedRadiusKm}km`;

  const searchBtnText = document.getElementById('btn-search-text');
  if (searchBtnText) searchBtnText.textContent = `Buscar Comércios a ${selectedRadiusKm}km de Mim`;
}

// -------------------------------------------------------------
// BUSCA E ENRIQUECIMENTO DE LEADS
// -------------------------------------------------------------
async function handleSearch(event) {
  event.preventDefault();

  const uf = document.getElementById('filter-uf').value;
  const cidade = document.getElementById('filter-cidade').value;
  const bairro = document.getElementById('filter-bairro').value;
  const cnae = document.getElementById('filter-cnae').value;
  const porte = document.getElementById('filter-porte').value;
  const limite = document.getElementById('filter-limite').value;

  const segSelect = document.getElementById('filter-segmento');
  const actSelect = document.getElementById('filter-atividade');
  const segmento = segSelect.options[segSelect.selectedIndex]?.text || '';
  const atividade = actSelect.options[actSelect.selectedIndex]?.getAttribute('data-nome') || '';

  const progressBar = document.getElementById('search-progress');
  const barFill = document.getElementById('progress-bar-fill');
  const barPercent = document.getElementById('progress-percent');
  const statusText = document.getElementById('progress-status-text');
  const btnSearch = document.getElementById('btn-search');

  btnSearch.disabled = true;
  progressBar.classList.remove('hidden');

  barFill.style.width = '30%';
  barPercent.textContent = '30%';
  statusText.innerHTML = isGpsActive
    ? `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-emerald-400"></i> Buscando ${atividade || 'comércios'} ao seu redor (raio ${selectedRadiusKm}km)...`
    : `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-emerald-400"></i> Buscando ${atividade} em ${cidade} (${bairro === 'TODOS' ? 'Geral' : bairro})...`;
  refreshIcons();

  const timer1 = setTimeout(() => {
    barFill.style.width = '65%';
    barPercent.textContent = '65%';
    statusText.innerHTML = '<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-emerald-400"></i> Enriquecendo telefones, WhatsApp e reputação no mapa...';
    refreshIcons();
  }, 400);

  try {
    const payload = {
      uf,
      cidade: isGpsActive ? 'Localização Atual' : cidade,
      bairro: isGpsActive ? undefined : bairro,
      cnae,
      segmento,
      atividade,
      termo_atividade: atividade,
      porte,
      limite,
      auto_enrich: true,
    };

    if (isGpsActive && userLatitude && userLongitude) {
      payload.latitude = userLatitude;
      payload.longitude = userLongitude;
      payload.raio_km = selectedRadiusKm;
    }

    const res = await fetch('/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const json = await res.json();
    clearTimeout(timer1);

    barFill.style.width = '100%';
    barPercent.textContent = '100%';
    statusText.innerHTML = `<i data-lucide="check-circle" class="w-3.5 h-3.5 text-emerald-400"></i> ${json.total || 0} lojistas encontrados e enriquecidos!`;
    refreshIcons();

    setTimeout(() => {
      progressBar.classList.add('hidden');
      btnSearch.disabled = false;
    }, 700);

    if (json.success) {
      await loadLeads();
      await loadKanbanMetrics();
    } else {
      alert('Erro na busca: ' + json.error);
    }
  } catch (err) {
    clearTimeout(timer1);
    progressBar.classList.add('hidden');
    btnSearch.disabled = false;
    alert('Erro de conexão: ' + err.message);
  }
}

// -------------------------------------------------------------
// LISTAGEM, TABELA E KANBAN
// -------------------------------------------------------------
function setViewMode(mode) {
  currentViewMode = mode;
  const btnTable = document.getElementById('btn-view-table');
  const btnKanban = document.getElementById('btn-view-kanban');
  const viewTable = document.getElementById('view-table');
  const viewKanban = document.getElementById('view-kanban');

  if (mode === 'table') {
    btnTable.className = 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 bg-slate-800 text-white';
    btnKanban.className = 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 text-slate-400 hover:text-white';
    viewTable.classList.remove('hidden');
    viewKanban.classList.add('hidden');
  } else {
    btnKanban.className = 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 bg-slate-800 text-white';
    btnTable.className = 'px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 text-slate-400 hover:text-white';
    viewKanban.classList.remove('hidden');
    viewTable.classList.add('hidden');
    renderKanban();
  }
  refreshIcons();
}

async function loadLeads() {
  try {
    const res = await fetch('/api/leads?limit=300');
    const json = await res.json();
    if (json.success) {
      allLeads = json.leads || [];
      renderTable(allLeads);
      if (currentViewMode === 'kanban') {
        renderKanban();
      }
    }
  } catch (err) {
    console.error('Erro ao carregar leads:', err);
  }
}

async function loadKanbanMetrics() {
  try {
    const res = await fetch('/api/leads/kanban');
    const json = await res.json();
    if (json.success && json.metrics) {
      const m = json.metrics;
      document.getElementById('metric-novo-lead').textContent = m.NOVO_LEAD || 0;
      document.getElementById('metric-primeiro-contato').textContent = m.PRIMEIRO_CONTATO || 0;
      document.getElementById('metric-em-negociacao').textContent = m.EM_NEGOCIACAO || 0;
      document.getElementById('metric-cliente-fechado').textContent = m.CLIENTE_FECHADO || 0;
      document.getElementById('metric-descartado').textContent = m.DESCARTADO || 0;

      ['NOVO_LEAD', 'PRIMEIRO_CONTATO', 'EM_NEGOCIACAO', 'CLIENTE_FECHADO', 'DESCARTADO'].forEach((col) => {
        const countEl = document.getElementById(`count-kanban-${col}`);
        if (countEl) countEl.textContent = m[col] || 0;
      });
    }
  } catch (err) {
    console.error('Erro ao carregar métricas:', err);
  }
}

function renderTable(leads) {
  const tbody = document.getElementById('leads-table-body');
  const emptyState = document.getElementById('table-empty-state');
  const mobileContainer = document.getElementById('leads-mobile-list');

  if (!leads || leads.length === 0) {
    if (tbody) tbody.innerHTML = '';
    if (mobileContainer) mobileContainer.innerHTML = '';
    if (emptyState) emptyState.classList.remove('hidden');
    return;
  }
  if (emptyState) emptyState.classList.add('hidden');

  // Renderiza cards touch nativos para celular
  renderMobileCards(leads);

  if (tbody) {
    tbody.innerHTML = leads
      .map((lead) => {
        const stars = lead.rating ? `⭐ ${lead.rating.toFixed(1)} (${lead.total_reviews || 0})` : 'Sem reviews';
        const isChecked = selectedLeadIds.has(lead.id) ? 'checked' : '';

        return `
        <tr class="hover:bg-slate-800/40 transition">
          <td class="p-3">
            <input type="checkbox" onchange="toggleSelectLead('${lead.id}', this)" ${isChecked} class="rounded bg-slate-800 border-slate-700 text-emerald-500">
          </td>
          <td class="p-3">
            <div class="font-bold text-slate-100 flex items-center gap-1.5 flex-wrap">
              <span>${lead.nome_fantasia || lead.razao_social}</span>
              ${lead.distancia_formatada ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-sky-500/20 text-sky-400 border border-sky-500/30" title="Distância estimada">📍 ${lead.distancia_formatada}</span>` : ''}
              ${lead.origem_fonte === 'BRASIL_API' ? '<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30" title="Comércio Real Oficial">Loja Real ✅</span>' : ''}
              ${lead.site_url ? `<a href="${lead.site_url}" target="_blank" class="text-slate-500 hover:text-emerald-400" title="Acessar site"><i data-lucide="globe" class="w-3 h-3"></i></a>` : ''}
            </div>
            <div class="text-[11px] text-slate-400 truncate max-w-xs">${lead.razao_social}</div>
            ${lead.socios_proprietario ? `<div class="text-[11px] text-sky-300 font-medium mt-0.5 flex items-center gap-1"><i data-lucide="user-check" class="w-3 h-3 text-sky-400"></i> Sócio: ${lead.socios_proprietario}</div>` : ''}
            ${lead.anotacoes ? `<div class="text-[10px] text-amber-300/90 mt-0.5 flex items-center gap-1"><i data-lucide="tag" class="w-2.5 h-2.5"></i> ${lead.anotacoes}</div>` : ''}
          </td>
          <td class="p-3">
            ${
              lead.cnpj && !lead.cnpj.startsWith('GPLACES-') && !lead.cnpj.startsWith('OSM-')
                ? `<div class="font-mono text-emerald-300 text-[11px] font-semibold">${lead.cnpj}</div>`
                : `<div class="text-[10px] text-slate-400 font-medium">Google Maps (Real)</div>`
            }
            <div class="flex items-center gap-1 mt-1">
              <span class="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">${lead.porte}</span>
              <button onclick="openCnpjLookupForLead('${lead.id}')" class="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-500/15 hover:bg-sky-600 text-sky-300 hover:text-white border border-sky-500/30 transition" title="Buscar Proprietário / Sócio (Receita)">👤 CNPJ/Sócio</button>
            </div>
          </td>
          <td class="p-3">
            <div class="text-slate-100 font-medium">${lead.bairro || 'Setor Central'}</div>
            <div class="text-[11px] text-slate-400 flex items-center gap-1.5 flex-wrap">
              <span>${lead.municipio} - ${lead.uf} ${lead.logradouro ? `• ${lead.logradouro}` : ''}</span>
              ${lead.latitude && lead.longitude ? `<a href="https://www.google.com/maps/dir/?api=1&destination=${lead.latitude},${lead.longitude}" target="_blank" class="inline-flex items-center gap-1 text-[10px] text-emerald-400 hover:text-emerald-300 font-medium" title="Abrir rota no Google Maps"><i data-lucide="navigation" class="w-3 h-3"></i> Rota</a>` : ''}
            </div>
          </td>
          <td class="p-3">
            <div class="text-amber-400 text-xs font-semibold">${stars}</div>
            <div class="text-[10px] text-slate-500">${lead.cnae_descricao || lead.origem_fonte}</div>
          </td>
          <td class="p-3">
            ${
              lead.whatsapp_url
                ? `<a href="${lead.whatsapp_url}" target="_blank" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600 text-emerald-400 hover:text-white border border-emerald-500/30 transition text-xs font-medium">
                    <i data-lucide="message-circle" class="w-3.5 h-3.5"></i> WhatsApp
                  </a>`
                : `<span class="text-slate-500 text-[11px]">Sem tel.</span>`
            }
            <div class="text-[11px] text-slate-400 mt-1">${lead.telefone_comercial || ''}</div>
          </td>
          <td class="p-3">
            <select onchange="updateLeadStatus('${lead.id}', this.value)" class="bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200 focus:outline-none focus:border-emerald-500">
              <option value="NOVO_LEAD" ${lead.status === 'NOVO_LEAD' ? 'selected' : ''}>Novo Lead</option>
              <option value="PRIMEIRO_CONTATO" ${lead.status === 'PRIMEIRO_CONTATO' ? 'selected' : ''}>Primeiro Contato</option>
              <option value="EM_NEGOCIACAO" ${lead.status === 'EM_NEGOCIACAO' ? 'selected' : ''}>Em Negociação</option>
              <option value="CLIENTE_FECHADO" ${lead.status === 'CLIENTE_FECHADO' ? 'selected' : ''}>Fechado ✅</option>
              <option value="DESCARTADO" ${lead.status === 'DESCARTADO' ? 'selected' : ''}>Descartado</option>
            </select>
          </td>
          <td class="p-3 text-right">
            <div class="flex items-center justify-end gap-1.5">
              <button onclick="openNotesModal('${lead.id}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition" title="Editar anotação">
                <i data-lucide="edit-3" class="w-3.5 h-3.5"></i>
              </button>
              <button onclick="deleteLead('${lead.id}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-400 hover:text-red-400 transition" title="Excluir">
                <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
              </button>
            </div>
          </td>
        </tr>
      `;
      })
      .join('');
  }

  refreshIcons();
}

// -------------------------------------------------------------
// CARDS TOUCH RESPONSIVOS PARA SMARTPHONE / CELULAR
// -------------------------------------------------------------
function renderMobileCards(leads) {
  const container = document.getElementById('leads-mobile-list');
  if (!container) return;

  if (!leads || leads.length === 0) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = leads
    .map((lead) => {
      const stars = lead.rating ? `⭐ ${lead.rating.toFixed(1)} (${lead.total_reviews || 0})` : 'Sem avaliações';
      const isChecked = selectedLeadIds.has(lead.id) ? 'checked' : '';
      const cleanPhone = lead.telefone_whatsapp || (lead.telefone_comercial ? lead.telefone_comercial.replace(/\D/g, '') : '');

      return `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5 shadow-md space-y-2.5">
        <!-- Topo: Nome, Distância e Checkbox -->
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-start gap-2 flex-1 min-w-0">
            <input type="checkbox" onchange="toggleSelectLead('${lead.id}', this)" ${isChecked} class="mt-1 rounded bg-slate-800 border-slate-700 text-emerald-500 w-4 h-4 flex-shrink-0">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <h3 class="font-bold text-white text-sm leading-tight">${lead.nome_fantasia || lead.razao_social}</h3>
                ${lead.origem_fonte === 'BRASIL_API' ? '<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">Oficial ✅</span>' : ''}
              </div>
              <p class="text-[11px] text-slate-400 truncate mt-0.5">${lead.razao_social}</p>
            </div>
          </div>
          <div class="flex flex-col items-end gap-1 flex-shrink-0">
            ${lead.distancia_formatada ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-500/20 text-sky-400 border border-sky-500/30">📍 ${lead.distancia_formatada}</span>` : ''}
            <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">${lead.porte}</span>
          </div>
        </div>

        <!-- CNPJ, Sócio e Avaliação -->
        <div class="space-y-1.5 bg-slate-950/70 px-2.5 py-2 rounded-lg border border-slate-800/80">
          <div class="flex items-center justify-between text-xs text-slate-400">
            ${
              lead.cnpj && !lead.cnpj.startsWith('GPLACES-') && !lead.cnpj.startsWith('OSM-')
                ? `<span class="font-mono text-[11px] text-emerald-300 font-semibold">${lead.cnpj}</span>`
                : `<span class="text-[11px] text-emerald-400/90 font-medium">✅ Empresa Real (Google Maps)</span>`
            }
            <span class="text-amber-400 font-semibold text-xs">${stars}</span>
          </div>
          ${lead.socios_proprietario ? `
            <div class="text-xs text-sky-300 font-medium flex items-center gap-1.5 pt-1 border-t border-slate-800/70">
              <i data-lucide="user-check" class="w-3.5 h-3.5 text-sky-400 flex-shrink-0"></i>
              <span>Sócio: ${lead.socios_proprietario}</span>
            </div>
          ` : `
            <div class="pt-1 border-t border-slate-800/70">
              <button type="button" onclick="openCnpjLookupForLead('${lead.id}')" class="text-[11px] text-sky-400 hover:text-sky-300 font-semibold flex items-center gap-1">
                <i data-lucide="user-search" class="w-3 h-3"></i> Buscar Proprietário / Sócio (CNPJ)
              </button>
            </div>
          `}
        </div>

        <!-- Endereço com Botão Como Chegar -->
        <div class="text-xs text-slate-300 space-y-1">
          <p class="font-medium text-slate-200">${lead.bairro || 'Bairro'} - ${lead.municipio} / ${lead.uf}</p>
          ${lead.logradouro ? `<p class="text-[11px] text-slate-400">${lead.logradouro} ${lead.numero ? `, nº ${lead.numero}` : ''}</p>` : ''}
          ${lead.latitude && lead.longitude ? `
            <a href="https://www.google.com/maps/dir/?api=1&destination=${lead.latitude},${lead.longitude}" target="_blank" class="inline-flex items-center gap-1.5 text-xs text-emerald-400 hover:text-emerald-300 font-semibold pt-0.5">
              <i data-lucide="navigation" class="w-3.5 h-3.5"></i> Abrir Rota no Google Maps / Waze
            </a>
          ` : ''}
        </div>

        <!-- Anotação / Observação se existir -->
        ${lead.anotacoes ? `
          <div class="text-xs bg-slate-950/80 border border-amber-500/30 p-2 rounded-lg text-amber-300/90 flex items-start gap-1.5">
            <i data-lucide="tag" class="w-3.5 h-3.5 text-amber-400 flex-shrink-0 mt-0.5"></i>
            <span class="flex-1">${lead.anotacoes}</span>
          </div>
        ` : ''}

        <!-- Botões de Contato (WhatsApp e Telefone) -->
        <div class="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800/80">
          ${lead.whatsapp_url ? `
            <a href="${lead.whatsapp_url}" target="_blank" class="w-full py-2 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs flex items-center justify-center gap-1.5 shadow">
              <i data-lucide="message-circle" class="w-3.5 h-3.5"></i> WhatsApp
            </a>
          ` : `
            <button disabled class="w-full py-2 px-3 rounded-lg bg-slate-800/60 text-slate-500 text-xs font-medium cursor-not-allowed">
              Sem WhatsApp
            </button>
          `}

          ${cleanPhone ? `
            <a href="tel:${cleanPhone}" class="w-full py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium text-xs flex items-center justify-center gap-1.5">
              <i data-lucide="phone" class="w-3.5 h-3.5"></i> Ligar
            </a>
          ` : `
            <button onclick="openNotesModal('${lead.id}')" class="w-full py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs flex items-center justify-center gap-1">
              <i data-lucide="edit-3" class="w-3.5 h-3.5"></i> Anotar
            </button>
          `}
        </div>

        <!-- Seletor de Status CRM e Ações -->
        <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-800/60">
          <div class="flex items-center gap-1.5">
            <span class="text-[11px] text-slate-400">Status:</span>
            <select onchange="updateLeadStatus('${lead.id}', this.value)" class="bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-200 focus:border-emerald-500">
              <option value="NOVO_LEAD" ${lead.status === 'NOVO_LEAD' ? 'selected' : ''}>Novo Lead</option>
              <option value="PRIMEIRO_CONTATO" ${lead.status === 'PRIMEIRO_CONTATO' ? 'selected' : ''}>Primeiro Contato</option>
              <option value="EM_NEGOCIACAO" ${lead.status === 'EM_NEGOCIACAO' ? 'selected' : ''}>Em Negociação</option>
              <option value="CLIENTE_FECHADO" ${lead.status === 'CLIENTE_FECHADO' ? 'selected' : ''}>Fechado ✅</option>
              <option value="DESCARTADO" ${lead.status === 'DESCARTADO' ? 'selected' : ''}>Descartado</option>
            </select>
          </div>
          <div class="flex items-center gap-1">
            <button onclick="openNotesModal('${lead.id}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs" title="Editar anotação">
              <i data-lucide="edit-3" class="w-3.5 h-3.5"></i>
            </button>
            <button onclick="deleteLead('${lead.id}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-400 hover:text-red-400 text-xs" title="Excluir">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
            </button>
          </div>
        </div>
      </div>
    `;
    })
    .join('');
}

function renderKanban() {
  const columns = {
    NOVO_LEAD: document.getElementById('kanban-col-NOVO_LEAD'),
    PRIMEIRO_CONTATO: document.getElementById('kanban-col-PRIMEIRO_CONTATO'),
    EM_NEGOCIACAO: document.getElementById('kanban-col-EM_NEGOCIACAO'),
    CLIENTE_FECHADO: document.getElementById('kanban-col-CLIENTE_FECHADO'),
    DESCARTADO: document.getElementById('kanban-col-DESCARTADO'),
  };

  Object.values(columns).forEach((col) => {
    if (col) col.innerHTML = '';
  });

  allLeads.forEach((lead) => {
    const col = columns[lead.status] || columns.NOVO_LEAD;
    if (!col) return;

    const card = document.createElement('div');
    card.className = 'bg-slate-950 border border-slate-800/90 rounded-xl p-3 shadow-md hover:border-slate-700 transition space-y-2';
    card.innerHTML = `
      <div class="flex items-start justify-between gap-1">
        <h4 class="font-bold text-white text-xs leading-tight">${lead.nome_fantasia || lead.razao_social}</h4>
        <div class="flex items-center gap-1 flex-shrink-0">
          ${lead.distancia_formatada ? `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-400 border border-sky-500/30">📍 ${lead.distancia_formatada}</span>` : ''}
          <span class="text-[10px] font-mono px-1 rounded bg-slate-800 text-slate-400">${lead.porte}</span>
        </div>
      </div>
      <p class="text-[11px] text-slate-400">${lead.bairro || 'Centro'}, ${lead.municipio}</p>
      ${lead.rating ? `<div class="text-[10px] text-amber-400 font-medium">⭐ ${lead.rating.toFixed(1)} (${lead.total_reviews || 0} reviews)</div>` : ''}
      
      ${lead.anotacoes ? `<div class="text-[10px] bg-slate-900 border border-slate-800 p-1.5 rounded text-amber-300/80 italic">"${lead.anotacoes}"</div>` : ''}

      <div class="pt-2 border-t border-slate-800/80 flex items-center justify-between">
        ${
          lead.whatsapp_url
            ? `<a href="${lead.whatsapp_url}" target="_blank" class="px-2 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600 text-emerald-400 hover:text-white text-[10px] font-semibold flex items-center gap-1 transition">
                <i data-lucide="message-circle" class="w-3 h-3"></i> WhatsApp
              </a>`
            : `<span class="text-[10px] text-slate-500">Sem tel.</span>`
        }

        <div class="flex items-center gap-1">
          <button onclick="openNotesModal('${lead.id}')" class="p-1 rounded bg-slate-800 text-slate-400 hover:text-white" title="Anotações">
            <i data-lucide="edit-3" class="w-3 h-3"></i>
          </button>
          <select onchange="updateLeadStatus('${lead.id}', this.value)" class="bg-slate-900 border border-slate-800 rounded px-1.5 py-1 text-[10px] text-slate-300">
            <option value="NOVO_LEAD" ${lead.status === 'NOVO_LEAD' ? 'selected' : ''}>Novo</option>
            <option value="PRIMEIRO_CONTATO" ${lead.status === 'PRIMEIRO_CONTATO' ? 'selected' : ''}>Contato</option>
            <option value="EM_NEGOCIACAO" ${lead.status === 'EM_NEGOCIACAO' ? 'selected' : ''}>Negociação</option>
            <option value="CLIENTE_FECHADO" ${lead.status === 'CLIENTE_FECHADO' ? 'selected' : ''}>Fechado</option>
            <option value="DESCARTADO" ${lead.status === 'DESCARTADO' ? 'selected' : ''}>Descartado</option>
          </select>
        </div>
      </div>
    `;
    col.appendChild(card);
  });

  refreshIcons();
}

async function updateLeadStatus(id, newStatus) {
  try {
    const res = await fetch(`/api/leads/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: newStatus }),
    });
    const json = await res.json();
    if (json.success) {
      const idx = allLeads.findIndex((l) => l.id === id);
      if (idx !== -1) allLeads[idx].status = newStatus;
      await loadKanbanMetrics();
      if (currentViewMode === 'kanban') renderKanban();
    }
  } catch (err) {
    alert('Erro ao atualizar status: ' + err.message);
  }
}

async function deleteLead(id) {
  if (!confirm('Deseja realmente remover este lead do radar?')) return;

  try {
    const res = await fetch(`/api/leads/${id}`, { method: 'DELETE' });
    const json = await res.json();
    if (json.success) {
      allLeads = allLeads.filter((l) => l.id !== id);
      renderTable(allLeads);
      await loadKanbanMetrics();
      if (currentViewMode === 'kanban') renderKanban();
    }
  } catch (err) {
    alert('Erro ao excluir: ' + err.message);
  }
}

// -------------------------------------------------------------
// ANOTAÇÕES RÁPIDAS
// -------------------------------------------------------------
function openNotesModal(id) {
  const lead = allLeads.find((l) => l.id === id);
  if (!lead) return;

  document.getElementById('modal-notes-lead-id').value = id;
  document.getElementById('modal-notes-title').textContent = `Anotações: ${lead.nome_fantasia || lead.razao_social}`;
  document.getElementById('modal-notes-text').value = lead.anotacoes || '';
  document.getElementById('modal-notes').classList.remove('hidden');
}

function closeNotesModal() {
  document.getElementById('modal-notes').classList.add('hidden');
}

async function saveLeadNotes() {
  const id = document.getElementById('modal-notes-lead-id').value;
  const text = document.getElementById('modal-notes-text').value;

  try {
    const res = await fetch(`/api/leads/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anotacoes: text }),
    });
    const json = await res.json();
    if (json.success) {
      const idx = allLeads.findIndex((l) => l.id === id);
      if (idx !== -1) allLeads[idx].anotacoes = text;
      closeNotesModal();
      renderTable(allLeads);
      if (currentViewMode === 'kanban') renderKanban();
    }
  } catch (err) {
    alert('Erro ao salvar anotação: ' + err.message);
  }
}

// -------------------------------------------------------------
// SELEÇÃO E ROTEIRIZAÇÃO GOOGLE MAPS
// -------------------------------------------------------------
function updateSelectionCounter() {
  const count = selectedLeadIds.size;
  const badge = document.getElementById('selection-counter-badge');
  const waBtnLabel = document.getElementById('btn-wa-list-label');
  if (badge) badge.textContent = `${count} selecionado(s)`;
  if (waBtnLabel) {
    waBtnLabel.textContent = count > 0
      ? `Criar Lista p/ Meu WhatsApp (${count})`
      : 'Criar Lista p/ Meu WhatsApp';
  }
}

function toggleSelectLead(id, checkbox) {
  if (checkbox.checked) {
    selectedLeadIds.add(id);
  } else {
    selectedLeadIds.delete(id);
  }
  updateSelectionCounter();
}

function toggleSelectAll(masterCheckbox) {
  selectAllVisibleLeads(masterCheckbox.checked);
}

function selectAllVisibleLeads(checked) {
  if (checked) {
    allLeads.forEach((l) => selectedLeadIds.add(l.id));
  } else {
    selectedLeadIds.clear();
  }
  const master = document.getElementById('select-all-leads');
  if (master) master.checked = checked;
  renderTable(allLeads);
  updateSelectionCounter();
}

function selectOnlyWhatsAppLeads() {
  selectedLeadIds.clear();
  allLeads.forEach((l) => {
    if (l.whatsapp_url || l.telefone_whatsapp || l.telefone_comercial) {
      selectedLeadIds.add(l.id);
    }
  });
  renderTable(allLeads);
  updateSelectionCounter();
}

async function generatePresencialRoute() {
  const ids = Array.from(selectedLeadIds);

  try {
    const res = await fetch('/api/leads/route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_ids: ids }),
    });

    const json = await res.json();
    if (json.success && json.google_maps_url) {
      const confirmOpen = confirm(
        `Rota gerada para ${json.total_pontos} estabelecimentos comerciais!\n\nDeseja abrir a rota no Google Maps agora?`
      );
      if (confirmOpen) {
        window.open(json.google_maps_url, '_blank');
      }
    } else {
      alert('Nenhum dos leads selecionados possui coordenadas de mapa válidas para roteirização.');
    }
  } catch (err) {
    alert('Erro ao gerar rota: ' + err.message);
  }
}

// -------------------------------------------------------------
// IMPORTAÇÃO CASA DOS DADOS (CSV / LISTA DE CNPJs) + SÓCIOS AUTO
// -------------------------------------------------------------
let lastImportedLeadIds = [];

function openImportModal() {
  lastImportedLeadIds = [];
  const resBox = document.getElementById('import-result-box');
  if (resBox) resBox.classList.add('hidden');
  document.getElementById('modal-import').classList.remove('hidden');
  refreshIcons();
}

function closeImportModal() {
  document.getElementById('modal-import').classList.add('hidden');
}

function handleImportFileSelected(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  const fileLabel = document.getElementById('import-file-name');
  if (fileLabel) fileLabel.textContent = `📄 Arquivo carregado: ${file.name} (${Math.round(file.size / 1024)} KB)`;

  const reader = new FileReader();
  reader.onload = (e) => {
    const text = String(e.target?.result || '');
    document.getElementById('import-content').value = text;
  };
  reader.readAsText(file, 'UTF-8');
}

async function submitImport() {
  const content = document.getElementById('import-content').value;
  if (!content || !content.trim()) {
    alert('Selecione um arquivo CSV ou cole os CNPJs antes de processar.');
    return;
  }

  const autoEnrich = document.getElementById('import-auto-enrich-owners')?.checked ?? true;
  const maxEnrich = Number(document.getElementById('import-max-enrich')?.value || 15);
  const btn = document.getElementById('btn-submit-import');
  const resBox = document.getElementById('import-result-box');

  btn.disabled = true;
  btn.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> <span>${autoEnrich ? 'Importando e buscando sócios na Receita...' : 'Importando...'}</span>`;
  refreshIcons();

  if (resBox) {
    resBox.classList.remove('hidden');
    resBox.innerHTML = `<p class="text-xs text-emerald-300 flex items-center gap-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Processando CNPJs e consultando quadro societário (QSA) na Receita Federal... aguarde alguns segundos.</p>`;
    refreshIcons();
  }

  try {
    const res = await fetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv_text: content,
        auto_enrich_owners: autoEnrich,
        max_enrich: maxEnrich,
      }),
    });
    const json = await res.json();

    if (json.success) {
      lastImportedLeadIds = json.lead_ids || [];
      document.getElementById('import-content').value = '';
      const fileInput = document.getElementById('import-file-input');
      if (fileInput) fileInput.value = '';

      await loadLeads();
      await loadKanbanMetrics();

      // Já seleciona automaticamente os leads importados
      if (lastImportedLeadIds.length > 0) {
        selectedLeadIds = new Set(lastImportedLeadIds);
        renderTable(allLeads);
        updateSelectionCounter();
      }

      if (resBox) {
        resBox.classList.remove('hidden');
        resBox.innerHTML = `
          <div class="space-y-2.5">
            <p class="text-xs text-emerald-300 font-bold">✅ ${json.message}</p>
            <div class="flex flex-wrap gap-2">
              <button type="button" onclick="sendImportedListToWhatsApp()" class="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow">
                <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar Essa Lista p/ Meu WhatsApp Agora
              </button>
              <button type="button" onclick="closeImportModal()" class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium">
                Ver na Tabela / CRM
              </button>
            </div>
          </div>
        `;
        refreshIcons();
      }
    } else {
      if (resBox) {
        resBox.classList.remove('hidden');
        resBox.innerHTML = `<p class="text-xs text-rose-400">❌ ${json.error}</p>`;
      } else {
        alert('Erro na importação: ' + json.error);
      }
    }
  } catch (err) {
    if (resBox) {
      resBox.classList.remove('hidden');
      resBox.innerHTML = `<p class="text-xs text-rose-400">❌ Erro de conexão: ${err.message}</p>`;
    } else {
      alert('Erro de conexão: ' + err.message);
    }
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<i data-lucide="check" class="w-4 h-4"></i> <span>Importar & Buscar Sócios</span>`;
    refreshIcons();
  }
}

function sendImportedListToWhatsApp() {
  closeImportModal();
  openWhatsAppListModal(lastImportedLeadIds, 'LISTA CASA DOS DADOS');
}

// -------------------------------------------------------------
// LIMPEZA DE RESULTADOS E RESET DE FILTROS
// -------------------------------------------------------------
async function clearSearchResults() {
  if (!confirm('Deseja limpar todos os estabelecimentos da busca e esvaziar o CRM?')) {
    return;
  }

  try {
    const res = await fetch('/api/leads/clear', { method: 'DELETE' });
    const json = await res.json();
    if (json.success) {
      allLeads = [];
      selectedLeadIds.clear();
      updateSelectionCounter();
      renderTable([]);
      await loadKanbanMetrics();
      if (currentViewMode === 'kanban') renderKanban();
    }
  } catch (err) {
    alert('Erro ao limpar: ' + err.message);
  }
}

function resetFilters() {
  document.getElementById('filter-uf').value = 'GO';
  onUfChanged('GO');
  if (cachedSegments.length > 0) {
    document.getElementById('filter-segmento').value = cachedSegments[0].id;
    onSegmentChanged(cachedSegments[0].id);
  }
  document.getElementById('filter-porte').value = 'TODOS';
  document.getElementById('filter-limite').value = '15';
}

// -------------------------------------------------------------
// ABAS E PESQUISA AVANÇADA POR QUALQUER CNAE (IBGE)
// -------------------------------------------------------------
function switchSearchTab(tab) {
  const quickPanel = document.getElementById('panel-search-quick');
  const advPanel = document.getElementById('panel-search-advanced');
  const btnQuick = document.getElementById('tab-search-quick');
  const btnAdv = document.getElementById('tab-search-advanced');

  if (tab === 'advanced') {
    quickPanel.classList.add('hidden');
    advPanel.classList.remove('hidden');
    btnAdv.className = 'flex-1 sm:flex-initial px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 bg-emerald-600 text-white shadow transition';
    btnQuick.className = 'flex-1 sm:flex-initial px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 text-slate-400 hover:text-white transition';
  } else {
    advPanel.classList.add('hidden');
    quickPanel.classList.remove('hidden');
    btnQuick.className = 'flex-1 sm:flex-initial px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 bg-emerald-600 text-white shadow transition';
    btnAdv.className = 'flex-1 sm:flex-initial px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 text-slate-400 hover:text-white transition';
  }
  refreshIcons();
}

function onCnaeSearchInput(query) {
  clearTimeout(cnaeSearchTimeout);
  cnaeSearchTimeout = setTimeout(async () => {
    const dropdown = document.getElementById('cnae-suggestions-dropdown');
    if (!dropdown) return;

    try {
      const res = await fetch(`/api/cnaes?q=${encodeURIComponent(query || '')}&limit=25`);
      const json = await res.json();
      if (!json.success || !json.cnaes || json.cnaes.length === 0) {
        dropdown.innerHTML = `<div class="p-3 text-xs text-slate-400">Nenhum CNAE encontrado para "${query}". Você pode pesquisar pelo termo livre mesmo assim!</div>`;
        dropdown.classList.remove('hidden');
        return;
      }

      dropdown.innerHTML = json.cnaes
        .map((c) => {
          const already = selectedAdvancedCnaes.some((x) => x.codigo === c.codigo);
          const safeDesc = c.descricao.replace(/'/g, "\\'").replace(/"/g, '&quot;');
          return `
            <button type="button" onclick="addSelectedCnae('${c.codigo}', '${safeDesc}')" class="w-full text-left px-3 py-2.5 hover:bg-slate-800 transition flex items-center justify-between gap-2 ${already ? 'opacity-50' : ''}">
              <div class="min-w-0">
                <span class="font-mono text-xs font-bold text-sky-400">${c.codigo}</span>
                <span class="text-xs text-slate-200 ml-1.5">${c.descricao}</span>
              </div>
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-emerald-400 flex-shrink-0">${already ? 'Selecionado' : '+ Adicionar'}</span>
            </button>
          `;
        })
        .join('');
      dropdown.classList.remove('hidden');
    } catch (err) {
      console.error('Erro ao buscar CNAEs:', err);
    }
  }, 180);
}

// Fecha o dropdown de CNAEs ao clicar fora
document.addEventListener('click', (e) => {
  const dropdown = document.getElementById('cnae-suggestions-dropdown');
  const input = document.getElementById('adv-cnae-input');
  if (dropdown && input && !dropdown.contains(e.target) && e.target !== input) {
    dropdown.classList.add('hidden');
  }
});

function addSelectedCnae(codigo, descricao) {
  if (!selectedAdvancedCnaes.some((c) => c.codigo === codigo)) {
    selectedAdvancedCnaes.push({ codigo, descricao });
  }
  const input = document.getElementById('adv-cnae-input');
  if (input) input.value = '';
  const dropdown = document.getElementById('cnae-suggestions-dropdown');
  if (dropdown) dropdown.classList.add('hidden');
  renderSelectedCnaeChips();
}

function removeSelectedCnae(codigo) {
  selectedAdvancedCnaes = selectedAdvancedCnaes.filter((c) => c.codigo !== codigo);
  renderSelectedCnaeChips();
}

function renderSelectedCnaeChips() {
  const container = document.getElementById('selected-cnaes-chips');
  if (!container) return;

  container.innerHTML = selectedAdvancedCnaes
    .map(
      (c) => `
      <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sky-600 text-white text-xs font-medium shadow">
        <span class="font-mono font-bold">${c.codigo}</span>
        <span class="max-w-[200px] truncate">- ${c.descricao}</span>
        <button type="button" onclick="removeSelectedCnae('${c.codigo}')" class="hover:text-rose-200 font-bold ml-0.5">✕</button>
      </span>
    `
    )
    .join('');
}

// -------------------------------------------------------------
// SELETORES DE CIDADES, SETORES E CNAEs NA BUSCA AVANÇADA
// -------------------------------------------------------------
async function onAdvUfChanged(uf) {
  try {
    const res = await fetch(`/api/locations/cities?uf=${encodeURIComponent(uf)}`);
    const json = await res.json();
    const citySelect = document.getElementById('adv-cidade');
    if (!citySelect) return;

    if (json.success && json.cities && json.cities.length > 0) {
      citySelect.innerHTML = json.cities
        .map((c, idx) => `<option value="${c.nome}" ${idx === 0 ? 'selected' : ''}>${c.nome}${c.uf === 'GO' && (c.nome === 'Goiânia' || c.nome === 'Aparecida de Goiânia') ? ' ⭐' : ''}</option>`)
        .join('');
      await onAdvCityChanged(json.cities[0].nome);
    } else {
      citySelect.innerHTML = `<option value="Capital">Capital / Principal</option>`;
      await onAdvCityChanged('Capital');
    }
  } catch (err) {
    console.error('Erro ao carregar cidades (Avançada):', err);
  }
}

async function onAdvCityChanged(cityName) {
  const uf = document.getElementById('adv-uf')?.value || 'GO';
  const sectorSelect = document.getElementById('adv-bairro');
  const customInput = document.getElementById('adv-bairro-custom');
  const badge = document.getElementById('adv-sectors-count-badge');
  if (!sectorSelect) return;

  if (customInput) {
    customInput.classList.add('hidden');
    customInput.value = '';
  }

  sectorSelect.innerHTML = '<option value="TODOS">Carregando setores...</option>';

  try {
    const res = await fetch(`/api/locations/sectors?city=${encodeURIComponent(cityName)}&uf=${encodeURIComponent(uf)}`);
    const json = await res.json();

    if (json.success && json.sectors && json.sectors.length > 0) {
      if (badge) badge.textContent = `${json.sectors.length} setores disponíveis`;
      const options = json.sectors.map((s) => `<option value="${s}">${s}</option>`).join('');
      sectorSelect.innerHTML = `
        <option value="TODOS" selected>Todos os Setores (${cityName})</option>
        ${options}
        <option value="__OUTRO__">✏️ Outro bairro (digitar manualmente)...</option>
      `;
    } else {
      if (badge) badge.textContent = 'Cidade inteira';
      sectorSelect.innerHTML = `
        <option value="TODOS" selected>Todos os Bairros (${cityName})</option>
        <option value="Centro">Centro Comercial</option>
        <option value="__OUTRO__">✏️ Digitar nome do bairro...</option>
      `;
    }
  } catch (err) {
    console.error('Erro ao buscar setores (Avançada):', err);
    sectorSelect.innerHTML = '<option value="TODOS">Todos os Setores</option><option value="__OUTRO__">✏️ Digitar bairro...</option>';
  }
}

function onAdvSectorChanged(val) {
  const customInput = document.getElementById('adv-bairro-custom');
  if (!customInput) return;
  if (val === '__OUTRO__') {
    customInput.classList.remove('hidden');
    customInput.focus();
  } else {
    customInput.classList.add('hidden');
    customInput.value = '';
  }
}

async function loadCnaeSections() {
  const secSelect = document.getElementById('adv-cnae-section');
  if (!secSelect) return;

  try {
    const res = await fetch('/api/cnaes/sections');
    const json = await res.json();
    if (json.success && json.sections && json.sections.length > 0) {
      secSelect.innerHTML = json.sections
        .map((s, idx) => `<option value="${s.id}" ${idx === 0 ? 'selected' : ''}>${s.id} - ${s.descricao} (${s.total})</option>`)
        .join('');
      await onAdvCnaeSectionChanged(json.sections[0].id);
    }
  } catch (err) {
    console.error('Erro ao carregar seções de CNAE:', err);
  }
}

async function onAdvCnaeSectionChanged(sectionId) {
  const cnaeSelect = document.getElementById('adv-cnae-select');
  const badge = document.getElementById('adv-cnae-count-badge');
  if (!cnaeSelect) return;

  cnaeSelect.innerHTML = '<option value="">Carregando CNAEs...</option>';

  try {
    const res = await fetch(`/api/cnaes?secao=${encodeURIComponent(sectionId)}&limit=500`);
    const json = await res.json();
    if (json.success && json.cnaes && json.cnaes.length > 0) {
      if (badge) badge.textContent = `${json.cnaes.length} CNAEs nesta área`;
      cnaeSelect.innerHTML = json.cnaes
        .map((c) => {
          const safeDesc = c.descricao.replace(/"/g, '&quot;');
          return `<option value="${c.codigo}" data-desc="${safeDesc}">${c.codigo} - ${c.descricao}</option>`;
        })
        .join('');
    } else {
      cnaeSelect.innerHTML = '<option value="">Nenhum CNAE encontrado</option>';
    }
  } catch (err) {
    console.error('Erro ao carregar CNAEs da seção:', err);
  }
}

function addSelectedCnaeFromDropdown() {
  const cnaeSelect = document.getElementById('adv-cnae-select');
  if (!cnaeSelect || !cnaeSelect.value) return;
  const opt = cnaeSelect.options[cnaeSelect.selectedIndex];
  const codigo = cnaeSelect.value;
  const descricao = opt?.getAttribute('data-desc') || opt?.textContent || codigo;
  addSelectedCnae(codigo, descricao);
}

function resetAdvancedFilters() {
  selectedAdvancedCnaes = [];
  renderSelectedCnaeChips();
  document.getElementById('adv-uf').value = 'GO';
  onAdvUfChanged('GO');
  document.getElementById('adv-cnae-input').value = '';
  document.getElementById('adv-razao').value = '';
  document.getElementById('adv-cep').value = '';
  document.getElementById('adv-ddd').value = '';
  document.getElementById('adv-com-telefone').checked = true;
  document.getElementById('adv-somente-celular').checked = false;
  document.getElementById('adv-com-email').checked = false;
  document.getElementById('adv-somente-mei').checked = false;
  document.getElementById('adv-excluir-mei').checked = false;
}

async function handleAdvancedSearch(event) {
  event.preventDefault();

  const uf = document.getElementById('adv-uf').value;
  const cidade = document.getElementById('adv-cidade').value.trim();
  const bairroSelectVal = document.getElementById('adv-bairro').value;
  const bairroCustomVal = (document.getElementById('adv-bairro-custom')?.value || '').trim();
  const bairro = bairroSelectVal === '__OUTRO__'
    ? bairroCustomVal
    : (bairroSelectVal === 'TODOS' ? '' : bairroSelectVal);

  const razao_social = document.getElementById('adv-razao').value.trim();
  const cep = document.getElementById('adv-cep').value.trim();
  const ddd = document.getElementById('adv-ddd').value.trim();
  const limite = document.getElementById('adv-limite').value;
  const freeCnaeText = document.getElementById('adv-cnae-input').value.trim();

  // Se o usuário não adicionou chips, usa automaticamente o CNAE selecionado no dropdown!
  let cnaesToSearch = [...selectedAdvancedCnaes];
  if (cnaesToSearch.length === 0 && !freeCnaeText) {
    const cnaeSelect = document.getElementById('adv-cnae-select');
    if (cnaeSelect && cnaeSelect.value) {
      const opt = cnaeSelect.options[cnaeSelect.selectedIndex];
      cnaesToSearch.push({
        codigo: cnaeSelect.value,
        descricao: opt?.getAttribute('data-desc') || opt?.textContent || cnaeSelect.value,
      });
    }
  }

  const somente_com_telefone = document.getElementById('adv-com-telefone').checked;
  const somente_celular = document.getElementById('adv-somente-celular').checked;
  const somente_com_email = document.getElementById('adv-com-email').checked;
  const somente_mei = document.getElementById('adv-somente-mei').checked;
  const excluir_mei = document.getElementById('adv-excluir-mei').checked;

  if (cnaesToSearch.length === 0 && !freeCnaeText && !razao_social) {
    alert('Escolha um CNAE na lista ou digite um ramo de atividade / Razão Social.');
    return;
  }

  const progressBar = document.getElementById('search-progress');
  const barFill = document.getElementById('progress-bar-fill');
  const barPercent = document.getElementById('progress-percent');
  const statusText = document.getElementById('progress-status-text');
  const btnSearch = document.getElementById('btn-adv-search');

  btnSearch.disabled = true;
  progressBar.classList.remove('hidden');
  barFill.style.width = '35%';
  barPercent.textContent = '35%';
  const labelBusca = cnaesToSearch.length > 0
    ? cnaesToSearch.map((c) => c.descricao).join(', ')
    : freeCnaeText || razao_social;
  statusText.innerHTML = `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin text-emerald-400"></i> Pesquisando "${labelBusca}" em ${cidade}${bairro ? ` (${bairro})` : ''}...`;
  refreshIcons();

  try {
    const payload = {
      uf,
      cidade,
      bairro: bairro || undefined,
      cnaes: cnaesToSearch.length > 0 ? cnaesToSearch : undefined,
      cnae: cnaesToSearch[0]?.codigo || undefined,
      atividade: freeCnaeText || cnaesToSearch[0]?.descricao || undefined,
      termo_atividade: freeCnaeText || cnaesToSearch[0]?.descricao || undefined,
      razao_social: razao_social || undefined,
      cep: cep || undefined,
      ddd: ddd || undefined,
      limite,
      somente_com_telefone,
      somente_celular,
      somente_com_email,
      somente_mei,
      excluir_mei,
      auto_enrich: true,
    };

    const res = await fetch('/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const json = await res.json();
    barFill.style.width = '100%';
    barPercent.textContent = '100%';
    statusText.innerHTML = `<i data-lucide="check-circle" class="w-3.5 h-3.5 text-emerald-400"></i> ${json.total || 0} empresa(s) encontrada(s)!`;
    refreshIcons();

    setTimeout(() => {
      progressBar.classList.add('hidden');
      btnSearch.disabled = false;
    }, 800);

    if (json.success) {
      await loadLeads();
      await loadKanbanMetrics();
      updateSelectionCounter();
    } else {
      alert('Erro na busca: ' + json.error);
    }
  } catch (err) {
    progressBar.classList.add('hidden');
    btnSearch.disabled = false;
    alert('Erro de conexão: ' + err.message);
  }
}

// -------------------------------------------------------------
// CRIAR LISTA & ENVIAR PARA MEU WHATSAPP
// -------------------------------------------------------------
async function openWhatsAppListModal(overrideLeadIds, overrideName) {
  let ids = Array.isArray(overrideLeadIds) && overrideLeadIds.length > 0
    ? overrideLeadIds
    : Array.from(selectedLeadIds);

  if (ids.length === 0) {
    // Se nenhum estiver marcado, usa todos os leads visíveis automaticamente!
    ids = allLeads.map((l) => l.id);
  }

  if (ids.length === 0) {
    alert('Faça uma busca primeiro para ter estabelecimentos disponíveis para montar sua lista!');
    return;
  }

  currentWhatsAppModalLeadIds = ids;

  const firstLead = allLeads.find((l) => ids.includes(l.id));
  const defaultTitle =
    overrideName ||
    (selectedAdvancedCnaes[0]?.descricao
      ? selectedAdvancedCnaes[0].descricao.split('-').pop().trim().toUpperCase()
      : (firstLead?.cnae_descricao || 'LISTA DE CONTATOS').toUpperCase());

  document.getElementById('wa-list-name').value = defaultTitle;
  document.getElementById('wa-my-number').value = savedMyWhatsappNumber || '';
  document.getElementById('modal-whatsapp-list').classList.remove('hidden');
  await refreshWhatsAppListPreview();
  refreshIcons();
}

function closeWhatsAppListModal() {
  document.getElementById('modal-whatsapp-list').classList.add('hidden');
}

async function refreshWhatsAppListPreview() {
  const nome = document.getElementById('wa-list-name').value.trim() || 'LISTA DE CONTATOS';
  const meu_whatsapp = document.getElementById('wa-my-number').value.trim();
  const incluir_proprietario = document.getElementById('wa-opt-socio').checked;
  const incluir_link_whatsapp = document.getElementById('wa-opt-link').checked;
  const incluir_endereco = document.getElementById('wa-opt-endereco').checked;
  const incluir_mapa = document.getElementById('wa-opt-mapa').checked;

  try {
    const res = await fetch('/api/lists/whatsapp-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nome,
        lead_ids: currentWhatsAppModalLeadIds,
        meu_whatsapp,
        save: false,
        incluir_proprietario,
        incluir_link_whatsapp,
        incluir_endereco,
        incluir_mapa,
      }),
    });
    const json = await res.json();
    if (json.success) {
      document.getElementById('wa-list-count').textContent = json.total_leads;
      document.getElementById('wa-list-preview').value = json.full_text;
      currentWhatsAppChunks = json.chunks || [];
      renderWhatsAppChunkButtons(currentWhatsAppChunks);
    }
  } catch (err) {
    console.error('Erro ao gerar prévia da lista:', err);
  }
}

function renderWhatsAppChunkButtons(chunks) {
  const container = document.getElementById('wa-chunks-buttons');
  if (!container) return;

  if (!chunks || chunks.length <= 1) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = `
    <div class="bg-emerald-950/30 border border-emerald-500/30 rounded-xl p-3 space-y-2">
      <p class="text-[11px] text-emerald-300 font-medium">Sua lista tem muitos contatos! Para o WhatsApp não cortar o texto, você pode enviar em ${chunks.length} partes:</p>
      <div class="flex flex-wrap gap-2">
        ${chunks
          .map(
            (c) => `
          <a href="${c.whatsapp_send_url}" target="_blank" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5 shadow">
            <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar Parte ${c.parte}/${c.total_partes} (${c.inicio}-${c.fim})
          </a>
        `
          )
          .join('')}
      </div>
    </div>
  `;
  refreshIcons();
}

async function saveAndSendWhatsAppList() {
  const nome = document.getElementById('wa-list-name').value.trim() || 'LISTA DE CONTATOS';
  const meu_whatsapp = document.getElementById('wa-my-number').value.trim();
  const incluir_proprietario = document.getElementById('wa-opt-socio').checked;
  const incluir_link_whatsapp = document.getElementById('wa-opt-link').checked;
  const incluir_endereco = document.getElementById('wa-opt-endereco').checked;
  const incluir_mapa = document.getElementById('wa-opt-mapa').checked;

  try {
    const res = await fetch('/api/lists/whatsapp-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nome,
        lead_ids: currentWhatsAppModalLeadIds,
        meu_whatsapp,
        save: true,
        incluir_proprietario,
        incluir_link_whatsapp,
        incluir_endereco,
        incluir_mapa,
      }),
    });
    const json = await res.json();
    if (!json.success) {
      alert('Erro ao criar lista: ' + json.error);
      return;
    }

    if (meu_whatsapp) savedMyWhatsappNumber = meu_whatsapp;
    currentWhatsAppChunks = json.chunks || [];
    renderWhatsAppChunkButtons(currentWhatsAppChunks);

    // Se o usuário editou manualmente a prévia e cabe numa mensagem, envia o texto editado
    const editedText = document.getElementById('wa-list-preview').value;
    if (currentWhatsAppChunks.length <= 1) {
      const baseWa = json.my_whatsapp ? `https://wa.me/${json.my_whatsapp}` : 'https://wa.me/';
      window.open(`${baseWa}?text=${encodeURIComponent(editedText)}`, '_blank');
    } else if (currentWhatsAppChunks[0]) {
      window.open(currentWhatsAppChunks[0].whatsapp_send_url, '_blank');
    }
  } catch (err) {
    alert('Erro ao salvar lista: ' + err.message);
  }
}

async function copyWhatsAppListText() {
  const text = document.getElementById('wa-list-preview').value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    alert('✅ Lista copiada! Agora basta colar no seu WhatsApp.');
  } catch {
    const ta = document.getElementById('wa-list-preview');
    ta.select();
    document.execCommand('copy');
    alert('✅ Lista copiada! Agora basta colar no seu WhatsApp.');
  }
}

// -------------------------------------------------------------
// MINHAS LISTAS SALVAS
// -------------------------------------------------------------
async function openSavedListsModal() {
  document.getElementById('modal-saved-lists').classList.remove('hidden');
  const container = document.getElementById('saved-lists-container');
  container.innerHTML = '<p class="text-slate-400 text-center py-6">Carregando listas salvas...</p>';

  try {
    const res = await fetch('/api/lists');
    const json = await res.json();
    if (!json.success || !json.lists || json.lists.length === 0) {
      container.innerHTML = '<p class="text-slate-500 text-center py-8">Você ainda não salvou nenhuma lista. Selecione alguns contatos e clique em "Criar Lista p/ Meu WhatsApp".</p>';
      return;
    }

    container.innerHTML = json.lists
      .map((lst) => {
        const safeName = (lst.nome || '').replace(/'/g, "\\'");
        return `
        <div class="bg-slate-950 border border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <h4 class="font-bold text-white text-sm truncate">${lst.nome}</h4>
            <p class="text-[11px] text-slate-400 mt-0.5">${lst.total_leads} contato(s) • ${lst.criado_em || ''}</p>
          </div>
          <div class="flex items-center gap-1.5 flex-shrink-0">
            <button onclick="openSavedListById('${lst.id}', '${safeName}')" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1">
              <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar
            </button>
            <button onclick="deleteSavedList('${lst.id}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-red-950 text-slate-400 hover:text-red-400">
              <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
            </button>
          </div>
        </div>
      `;
      })
      .join('');
    refreshIcons();
  } catch (err) {
    container.innerHTML = `<p class="text-rose-400 text-center py-6">Erro ao carregar listas: ${err.message}</p>`;
  }
}

function closeSavedListsModal() {
  document.getElementById('modal-saved-lists').classList.add('hidden');
}

async function openSavedListById(id, nome) {
  try {
    const res = await fetch(`/api/lists/${id}`);
    const json = await res.json();
    if (json.success && json.list) {
      closeSavedListsModal();
      openWhatsAppListModal(json.list.lead_ids, nome || json.list.nome);
    }
  } catch (err) {
    alert('Erro ao abrir lista: ' + err.message);
  }
}

async function deleteSavedList(id) {
  if (!confirm('Deseja excluir esta lista salva?')) return;
  try {
    await fetch(`/api/lists/${id}`, { method: 'DELETE' });
    openSavedListsModal();
  } catch (err) {
    alert('Erro ao excluir lista: ' + err.message);
  }
}

// -------------------------------------------------------------
// CONSULTAR CNPJ & PROPRIETÁRIO / SÓCIOS (RECEITA FEDERAL)
// -------------------------------------------------------------
function openCnpjLookupModal() {
  lastCnpjLookupResult = null;
  document.getElementById('cnpj-lookup-target-lead-id').value = '';
  document.getElementById('cnpj-modal-title').textContent = 'Consultar Proprietário / Sócios por CNPJ';
  document.getElementById('cnpj-lookup-input').value = '';
  document.getElementById('cnpj-lookup-google-hint').classList.add('hidden');
  document.getElementById('cnpj-lookup-result').classList.add('hidden');
  document.getElementById('modal-cnpj-lookup').classList.remove('hidden');
  refreshIcons();
}

function openCnpjLookupForLead(leadId) {
  const lead = allLeads.find((l) => l.id === leadId);
  if (!lead) return;

  lastCnpjLookupResult = null;
  document.getElementById('cnpj-lookup-target-lead-id').value = lead.id;
  document.getElementById('cnpj-modal-title').textContent = `Proprietário: ${lead.nome_fantasia || lead.razao_social}`;

  const cleanDigits = (lead.cnpj || '').replace(/\D/g, '');
  const input = document.getElementById('cnpj-lookup-input');
  const hintBox = document.getElementById('cnpj-lookup-google-hint');
  const googleLink = document.getElementById('cnpj-lookup-google-link');

  document.getElementById('cnpj-lookup-result').classList.add('hidden');
  document.getElementById('modal-cnpj-lookup').classList.remove('hidden');

  if (cleanDigits.length === 14) {
    input.value = lead.cnpj;
    hintBox.classList.add('hidden');
    executeCnpjLookup();
  } else {
    input.value = '';
    hintBox.classList.remove('hidden');
    const searchQ = encodeURIComponent(`"${lead.nome_fantasia || lead.razao_social}" "${lead.municipio}" CNPJ`);
    googleLink.href = `https://www.google.com/search?q=${searchQ}`;
  }
  refreshIcons();
}

function closeCnpjLookupModal() {
  document.getElementById('modal-cnpj-lookup').classList.add('hidden');
}

async function executeCnpjLookup() {
  const cnpj = document.getElementById('cnpj-lookup-input').value.trim();
  const targetLeadId = document.getElementById('cnpj-lookup-target-lead-id').value;
  const resultBox = document.getElementById('cnpj-lookup-result');
  const btn = document.getElementById('btn-cnpj-lookup-go');

  if (!cnpj || cnpj.replace(/\D/g, '').length !== 14) {
    alert('Informe um CNPJ válido com 14 dígitos.');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Buscando...';
  resultBox.classList.remove('hidden');
  resultBox.innerHTML = '<p class="text-slate-400">Consultando Receita Federal (Sócios / QSA)...</p>';

  try {
    const endpoint = targetLeadId ? `/api/leads/${targetLeadId}/enrich-cnpj` : '/api/cnpj/lookup';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnpj, save_as_lead: false }),
    });
    const json = await res.json();

    if (!json.success) {
      resultBox.innerHTML = `<p class="text-rose-400">${json.error || 'Erro ao consultar CNPJ.'}</p>`;
      return;
    }

    const d = targetLeadId ? json.owner_info : json.data;
    lastCnpjLookupResult = d;

    if (targetLeadId) {
      await loadLeads();
    }

    resultBox.innerHTML = `
      <div class="space-y-2">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h4 class="font-bold text-white text-sm">${d.nome_fantasia || d.razao_social}</h4>
            <p class="text-[11px] text-slate-400">${d.razao_social}</p>
          </div>
          <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">${d.situacao_cadastral}</span>
        </div>

        <div class="bg-sky-950/40 border border-sky-500/30 rounded-lg p-2.5">
          <p class="text-[10px] uppercase tracking-wider text-sky-400 font-bold mb-1">👤 Proprietário / Sócios (QSA)</p>
          <p class="text-xs text-white font-semibold">${d.socios_proprietario || 'Não informado'}</p>
        </div>

        <div class="grid grid-cols-2 gap-2 text-[11px]">
          <div><span class="text-slate-400">CNPJ:</span> <span class="font-mono text-slate-200">${d.cnpj_formatado}</span></div>
          <div><span class="text-slate-400">Porte:</span> <span class="text-slate-200 font-semibold">${d.porte}</span></div>
          <div><span class="text-slate-400">Telefone:</span> <span class="text-emerald-400 font-semibold">${d.telefone_comercial || 'Não informado'}</span></div>
          <div><span class="text-slate-400">E-mail:</span> <span class="text-slate-200">${d.email || 'Não informado'}</span></div>
        </div>

        <div class="text-[11px] text-slate-300">
          <span class="text-slate-400">CNAE:</span> ${d.cnae_principal} - ${d.cnae_descricao}
        </div>
        <div class="text-[11px] text-slate-300">
          <span class="text-slate-400">Endereço:</span> ${d.logradouro}, ${d.numero} - ${d.bairro}, ${d.municipio}/${d.uf}
        </div>

        <div class="flex flex-wrap gap-2 pt-2 border-t border-slate-800">
          ${d.whatsapp_url ? `<a href="${d.whatsapp_url}" target="_blank" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center gap-1.5"><i data-lucide="message-circle" class="w-3.5 h-3.5"></i> Abrir WhatsApp</a>` : ''}
          ${!targetLeadId ? `<button type="button" onclick="saveCurrentCnpjAsLead()" class="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-semibold flex items-center gap-1.5"><i data-lucide="plus-circle" class="w-3.5 h-3.5"></i> Adicionar na Minha Lista / CRM</button>` : `<span class="text-emerald-400 font-semibold flex items-center gap-1">✅ Sócio e CNPJ salvos neste contato!</span>`}
        </div>
      </div>
    `;
    refreshIcons();
  } catch (err) {
    resultBox.innerHTML = `<p class="text-rose-400">Erro de conexão: ${err.message}</p>`;
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i data-lucide="search" class="w-4 h-4"></i> Consultar';
    refreshIcons();
  }
}

async function saveCurrentCnpjAsLead() {
  if (!lastCnpjLookupResult) return;
  try {
    const res = await fetch('/api/cnpj/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cnpj: lastCnpjLookupResult.cnpj, save_as_lead: true }),
    });
    const json = await res.json();
    if (json.success) {
      alert('✅ Empresa e dados do proprietário adicionados ao CRM!');
      closeCnpjLookupModal();
      await loadLeads();
      await loadKanbanMetrics();
    }
  } catch (err) {
    alert('Erro ao salvar: ' + err.message);
  }
}

async function enrichBatchCnpjsAndOwners() {
  if (!allLeads || allLeads.length === 0) {
    alert('Faça uma busca primeiro para ter estabelecimentos na lista!');
    return;
  }

  const ids = selectedLeadIds.size > 0
    ? Array.from(selectedLeadIds)
    : allLeads.map((l) => l.id);

  const btn = document.getElementById('btn-batch-cnpj');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> <span>Buscando CNPJs...</span>`;
    refreshIcons();
  }

  try {
    const res = await fetch('/api/leads/enrich-cnpjs-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_ids: ids }),
    });
    const json = await res.json();
    if (json.success) {
      await loadLeads();
      await loadKanbanMetrics();
      alert(`🏛️ ${json.message}`);
    } else {
      alert('Aviso: ' + (json.error || 'Não foi possível enriquecer.'));
    }
  } catch (err) {
    alert('Erro ao buscar CNPJs: ' + err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<i data-lucide="building-2" class="w-4 h-4"></i> <span>Buscar CNPJs & Sócios</span>`;
      refreshIcons();
    }
  }
}
