import { createInitialState, applyOp, getActiveHeatersList } from './reducer.js';
import * as db from './db.js';
import * as api from './api.js';

let state = createInitialState();
let lastServerId = 0;
let isSyncing = false;
let currentTab = 'heaters';
let currentFilter = 'all';
let currentDetailId = null;
let sortField = 'invNumber';
let sortAsc = true;

const PRINT_KEY = 'electro_print_settings';

// Инициализация
document.addEventListener('DOMContentLoaded', async () => {
  const token = localStorage.getItem('electro_auth');
  if (!token) {
    document.getElementById('loginScreen').classList.remove('hidden');
    return;
  }
  
  document.getElementById('loginScreen').classList.add('hidden');
  document.getElementById('mainScreen').classList.remove('hidden');
  
  try {
    const savedState = await db.loadStateFromDB();
    if (savedState) state = savedState;
    lastServerId = await db.getMeta('lastServerId') || 0;
  } catch (e) { console.error("Ошибка БД:", e); }
  
  render();
  updateStatusBar();
  if (navigator.onLine) sync();
});

// Синхронизация
window.sync = async function() {
  if (isSyncing) return;
  if (!navigator.onLine) return updateStatusBar('offline');
  isSyncing = true;
  updateStatusBar('syncing');
  try {
    let hasMore = true;
    while (hasMore) {
      const res = await api.fetchLog(lastServerId);
      if (res.ops && res.ops.length > 0) {
        for (const opRecord of res.ops) {
          try {
            const parsed = JSON.parse(opRecord.data);
            if (!parsed.op || !parsed.payload) continue;
            applyOp(state, { type: parsed.op, payload: parsed.payload }, opRecord.received_at);
            lastServerId = Math.max(lastServerId, opRecord.id);
          } catch(err) {}
        }
        hasMore = res.hasMore;
      } else { hasMore = false; }
    }
    await db.setMeta('lastServerId', lastServerId);

    const outbox = await db.getOutbox();
    if (outbox.length > 0) {
      const res = await api.pushOps(outbox);
      if (res.success) await db.clearOutbox(outbox.map(b => b.uuid));
    }
    await db.saveStateToDB(state);
    render();
    updateStatusBar('synced');
  } catch (err) {
    updateStatusBar('error', err.message);
  } finally { isSyncing = false; }
};

// Логин
window.login = async () => {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) return;
  const btn = document.querySelector('#loginScreen button');
  btn.textContent = 'Проверка...'; btn.disabled = true;
  try {
    const r = await fetch('https://electro-api.oleg-prudkov.workers.dev/api/ops?after=0&limit=1', { headers: { 'x-auth-token': token } });
    if (!r.ok) throw new Error('Неверный токен');
    localStorage.setItem('electro_auth', token);
    location.reload();
  } catch (e) {
    document.getElementById('loginError').textContent = e.message;
    btn.textContent = 'Войти'; btn.disabled = false;
  }
};

window.logout = () => { localStorage.removeItem('electro_auth'); location.reload(); };

// Сохранение
async function saveLocalOp(op) {
  try {
    await db.addOpToOutbox(op);
    applyOp(state, op, new Date().toISOString());
    await db.saveStateToDB(state);
    render();
    if (navigator.onLine) sync();
  } catch (e) { alert("Ошибка сохранения: " + e.message); }
}

// Автоматический расчет даты (+10 лет)
window.calculateExpiryDate = () => {
  const manDate = document.getElementById('hManufactured').value;
  if (!manDate) return;
  const d = new Date(manDate);
  d.setFullYear(d.getFullYear() + 10);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  document.getElementById('hExpires').value = `${yyyy}-${mm}-${dd}`;
};

// ===== ЭКСПОРТ И ИМПОРТ =====
window.exportData = async () => {
  try {
    let allOps = [];
    let afterId = 0;
    let hasMore = true;
    
    if (navigator.onLine) {
      try {
        while (hasMore) {
          const res = await api.fetchLog(afterId);
          if (res.ops && res.ops.length > 0) {
            for (const opRecord of res.ops) {
              allOps.push({
                id: opRecord.id,
                uuid: opRecord.uuid,
                data: opRecord.data,
                received_at: opRecord.received_at
              });
              afterId = Math.max(afterId, opRecord.id);
            }
            hasMore = res.hasMore;
          } else { hasMore = false; }
        }
      } catch (e) {
        console.warn("Сеть недоступна, экспортируем только локальные данные");
      }
    }

    const outbox = await db.getOutbox();
    for (const local of outbox) {
      allOps.push({
        id: 'local',
        uuid: local.uuid,
        data: JSON.stringify({ op: local.type, payload: local.payload }),
        received_at: local.createdAt,
        isLocal: true
      });
    }

    allOps.sort((a, b) => {
      if (a.id === 'local' && b.id !== 'local') return 1;
      if (a.id !== 'local' && b.id === 'local') return -1;
      if (a.id === 'local' && b.id === 'local') return new Date(a.received_at) - new Date(b.received_at);
      return a.id - b.id;
    });

    const exportObj = {
      version: 1,
      exportedAt: new Date().toISOString(),
      stateSnapshot: state,
      operations: allOps
    };

    const blob = new Blob([JSON.stringify(exportObj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `electro_backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch (e) {
    alert("Ошибка экспорта: " + e.message);
  }
};

window.importData = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  
  if (!confirm('Импортировать данные? Текущие локальные изменения будут сохранены, а новые данные добавятся в очередь на синхронизацию.')) {
    event.target.value = '';
    return;
  }

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const content = JSON.parse(e.target.result);
      if (!content.operations || !Array.isArray(content.operations)) {
        throw new Error('Неверный формат файла: отсутствует массив operations');
      }

      let count = 0;
      for (const opRecord of content.operations) {
        const uuid = opRecord.uuid || crypto.randomUUID();
        
        let parsed;
        try {
          parsed = typeof opRecord.data === 'string' ? JSON.parse(opRecord.data) : opRecord.data;
        } catch (err) {
          console.warn("Пропущена операция с невалидным JSON:", opRecord);
          continue;
        }

        if (!parsed.op || !parsed.payload) continue;

        await db.addOpToOutbox({
          uuid: uuid,
          type: parsed.op,
          payload: parsed.payload
        });

        applyOp(state, { type: parsed.op, payload: parsed.payload }, opRecord.received_at || new Date().toISOString());
        count++;
      }

      await db.saveStateToDB(state);
      render();
      alert(`Импортировано операций: ${count}. Запускаем синхронизацию...`);
      
      if (navigator.onLine) sync();
      
    } catch (err) {
      alert("Ошибка импорта: " + err.message);
    } finally {
      event.target.value = '';
    }
  };
  reader.readAsText(file);
};

// Клик по заголовку таблицы
window.sortBy = (field) => {
  if (sortField === field) {
    sortAsc = !sortAsc;
  } else {
    sortField = field;
    sortAsc = true;
  }
  render();
};

// ===== ПЕЧАТЬ =====
window.openPrintModal = () => {
  const saved = localStorage.getItem(PRINT_KEY);
  if (saved) {
    try {
      const s = JSON.parse(saved);
      document.getElementById('printAgreedBy').value = s.agreedBy || 'Начальник пожарной части';
      document.getElementById('printAgreedName').value = s.agreedName || '';
      document.getElementById('printApprovedBy').value = s.approvedBy || 'Начальник промысла';
      document.getElementById('printApprovedName').value = s.approvedName || '';
      document.getElementById('printCompiledBy').value = s.compiledBy || 'Главный специалист УЖО АО «СТНГ»';
      document.getElementById('printCompiledName').value = s.compiledName || '';
    } catch(e) {}
  } else {
    document.getElementById('printAgreedBy').value = 'Начальник пожарной части';
    document.getElementById('printApprovedBy').value = 'Начальник промысла';
    document.getElementById('printCompiledBy').value = 'Главный специалист УЖО АО «СТНГ»';
  }
  document.getElementById('printModal').classList.remove('hidden');
};

window.clearPrintSettings = () => {
  localStorage.removeItem(PRINT_KEY);
  document.getElementById('printAgreedBy').value = 'Начальник пожарной части';
  document.getElementById('printAgreedName').value = '';
  document.getElementById('printApprovedBy').value = 'Начальник промысла';
  document.getElementById('printApprovedName').value = '';
  document.getElementById('printCompiledBy').value = 'Главный специалист УЖО АО «СТНГ»';
  document.getElementById('printCompiledName').value = '';
};

window.doPrint = () => {
  const settings = {
    agreedBy: document.getElementById('printAgreedBy').value,
    agreedName: document.getElementById('printAgreedName').value,
    approvedBy: document.getElementById('printApprovedBy').value,
    approvedName: document.getElementById('printApprovedName').value,
    compiledBy: document.getElementById('printCompiledBy').value,
    compiledName: document.getElementById('printCompiledName').value,
  };
  localStorage.setItem(PRINT_KEY, JSON.stringify(settings));

  document.getElementById('pAgreedBy').textContent = settings.agreedBy;
  document.getElementById('pAgreedName').textContent = settings.agreedName ? `__________ /${settings.agreedName}/` : '';

  document.getElementById('pApprovedBy').textContent = settings.approvedBy;
  document.getElementById('pApprovedName').textContent = settings.approvedName ? `__________ /${settings.approvedName}/` : '';

  document.getElementById('pCompiledBy').textContent = settings.compiledBy;
  document.getElementById('pCompiledName').textContent = settings.compiledName ? `__________ /${settings.compiledName}/` : '';

  // Собираем обогреватели с учётом фильтров
  let list = getActiveHeatersList(state);

  const search = document.getElementById('searchInput').value.toLowerCase();
  if (search) list = list.filter(h => 
    (h.name||'').toLowerCase().includes(search) || 
    (h.invNumber||'').toLowerCase().includes(search) ||
    (h.serialNumber||'').toLowerCase().includes(search)
  );
  if (currentFilter !== 'all') list = list.filter(h => h.status === currentFilter);

  // Сортировка: по помещению, затем по инв. номеру
  list.sort((a, b) => {
    const roomA = a.roomName || '';
    const roomB = b.roomName || '';
    const roomCmp = roomA.localeCompare(roomB, 'ru');
    if (roomCmp !== 0) return roomCmp;
    const invA = parseInt(a.invNumber) || 999999;
    const invB = parseInt(b.invNumber) || 999999;
    return invA - invB;
  });

  const tbody = document.getElementById('printTableBody');
  tbody.innerHTML = '';

  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="10" style="text-align:center;">Нет данных для печати</td></tr>';
  } else {
    list.forEach((h, idx) => {
      const tr = document.createElement('tr');
      const expires = h.expiresAt ? new Date(h.expiresAt).toLocaleDateString('ru-RU') : '';
      tr.innerHTML = `
        <td>${idx + 1}</td>
        <td>${h.name || ''}</td>
        <td>${h.serialNumber || 'Б/Н'}</td>
        <td>${h.invNumber || ''}</td>
        <td>${expires}</td>
        <td>${h.voltageV || ''}</td>
        <td>${h.powerW || ''}</td>
        <td>${h.heatingElement || ''}</td>
        <td>${getKindText(h.kind)}</td>
        <td>${h.roomName !== '(помещение удалено)' ? h.roomName : ''}</td>
      `;
      tbody.appendChild(tr);
    });
  }

  document.getElementById('printModal').classList.add('hidden');
  
  setTimeout(() => window.print(), 100);
};

// Рендер
function render() {
  const tbody = document.getElementById('tableBody');
  const thead = document.getElementById('tableHead');
  if(!tbody || !thead) return;
  tbody.innerHTML = '';
  
  if (currentTab === 'heaters') {
    const arrow = (field) => sortField === field ? (sortAsc ? ' ▲' : ' ▼') : '';
    
    thead.innerHTML = `
      <tr>
        <th class="sortable" onclick="sortBy('invNumber')">Инв. №${arrow('invNumber')}</th>
        <th class="sortable" onclick="sortBy('name')">Наименование${arrow('name')}</th>
        <th>Помещение</th>
        <th class="sortable" onclick="sortBy('serialNumber')">Зав. №${arrow('serialNumber')}</th>
        <th>U, В</th>
        <th class="sortable" onclick="sortBy('powerW')">P, Вт${arrow('powerW')}</th>
        <th>Исполнение</th>
        <th>Дата изг.</th>
        <th>Дата вывода</th>
        <th class="sortable" onclick="sortBy('updatedAt')">Изменён${arrow('updatedAt')}</th>
        <th class="sortable" onclick="sortBy('status')">Статус${arrow('status')}</th>
      </tr>
    `;

    let list = getActiveHeatersList(state);
    const search = document.getElementById('searchInput').value.toLowerCase();
    if (search) list = list.filter(h => 
      (h.name||'').toLowerCase().includes(search) || 
      (h.invNumber||'').toLowerCase().includes(search) ||
      (h.serialNumber||'').toLowerCase().includes(search)
    );
    if (currentFilter !== 'all') list = list.filter(h => h.status === currentFilter);

    list.sort((a, b) => {
      let valA = a[sortField];
      let valB = b[sortField];
      if (valA == null) valA = '';
      if (valB == null) valB = '';
      if (sortField === 'invNumber') {
        const numA = parseInt(valA) || 0;
        const numB = parseInt(valB) || 0;
        return sortAsc ? numA - numB : numB - numA;
      }
      if (typeof valA === 'string' && typeof valB === 'string') {
        return sortAsc ? valA.localeCompare(valB, 'ru') : valB.localeCompare(valA, 'ru');
      }
      return sortAsc ? valA - valB : valB - valA;
    });

    if(list.length === 0) tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;color:gray;">Нет данных</td></tr>`;

    for (const h of list) {
      const tr = document.createElement('tr');
      tr.onclick = (e) => {
        if(e.target.tagName !== 'BUTTON' && e.target.tagName !== 'SPAN') openDetail(h.id);
      };
      
      const fmtDate = (iso) => iso ? new Date(iso).toLocaleDateString('ru-RU', {day: '2-digit', month: '2-digit', year: '2-digit'}) : '—';
      const fmtDateTime = (iso) => iso ? new Date(iso).toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute:'2-digit'}).replace(',', '') : '—';
      
      tr.innerHTML = `
        <td><span class="badge badge-inv">${h.invNumber || '—'}</span></td>
        <td class="col-name" title="${h.name}">${h.name}</td>
        <td class="col-name" title="${h.roomName}">${h.roomName !== '(помещение удалено)' ? h.roomName : '—'}</td>
        <td>${h.serialNumber || '—'}</td>
        <td>${h.voltageV || '—'}</td>
        <td>${h.powerW || '—'}</td>
        <td class="col-kind" title="${getKindText(h.kind)}">${getKindText(h.kind)}</td>
        <td>${fmtDate(h.manufacturedAt)}</td>
        <td>${fmtDate(h.expiresAt)}</td>
        <td style="font-size:11px; color:gray;">${fmtDateTime(h.updatedAt)}</td>
        <td><span class="badge badge-${h.status}">${getStatusText(h.status)}</span></td>
      `;
      tbody.appendChild(tr);
    }
  } else if (currentTab === 'rooms') {
    thead.innerHTML = `<tr><th>Объект / Помещение</th><th>Тип</th><th>Номер</th><th></th></tr>`;
    const sites = Object.values(state.sites).filter(s => !s.deleted);
    const rooms = Object.values(state.rooms).filter(r => !r.deleted);
    
    if(sites.length === 0) tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:gray;">Сначала создайте объект</td></tr>`;
    else {
      for (const s of sites) {
        const trSite = document.createElement('tr');
        trSite.style.background = 'rgba(255,255,255,0.05)';
        trSite.innerHTML = `<td colspan="3" style="font-weight:bold; color:var(--primary); font-size:15px;">🏢 ${s.name}</td>
          <td style="text-align:right;">
            <button class="btn-icon" onclick="event.stopPropagation(); editSite('${s.id}')">✏️</button>
            <button class="btn-icon" onclick="event.stopPropagation(); deleteSite('${s.id}')">🗑️</button>
          </td>`;
        tbody.appendChild(trSite);

        const sRooms = rooms.filter(r => r.siteId === s.id);
        if (sRooms.length === 0) tbody.innerHTML += `<tr><td colspan="4" style="color:gray; font-size:12px; padding-left:30px;">Нет помещений</td></tr>`;
        for (const r of sRooms) {
          const trRoom = document.createElement('tr');
          trRoom.innerHTML = `
            <td style="padding-left:30px;">└ ${r.name}</td>
            <td>${getRoomKindText(r.kind)}</td>
            <td>${r.number || '—'}</td>
            <td style="text-align:right;">
              <button class="btn-icon" onclick="editRoom('${r.id}')">✏️</button>
              <button class="btn-icon" onclick="deleteRoom('${r.id}')">🗑️</button>
            </td>
          `;
          tbody.appendChild(trRoom);
        }
      }
    }
  }
}

function getStatusText(s) { return { active: 'Активен', repair: 'Ремонт', warehouse: 'Склад', written_off: 'Списан' }[s] || s; }
function getRoomKindText(k) { return { wagon: 'Вагон', room: 'Комната', building: 'Здание', other: 'Другое' }[k] || '—'; }
function getKindText(k) { return { oil: 'Радиатор масляный', convector: 'Конвектор', curtain: 'Тепловая завеса', gun: 'Тепловая пушка', other: 'Другое' }[k] || '—'; }

// Вкладки
window.switchTab = (tab) => {
  currentTab = tab;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.remove('active'));
  document.getElementById(`tab-${tab}`).classList.add('active');
  document.getElementById('fab-heaters').classList.toggle('hidden', tab !== 'heaters');
  document.getElementById('fab-sites').classList.toggle('hidden', tab !== 'rooms');
  document.getElementById('fab-rooms').classList.toggle('hidden', tab !== 'rooms');
  render();
};

window.setFilter = (f) => {
  currentFilter = f;
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`filter-${f}`).classList.add('active');
  render();
};

document.getElementById('searchInput')?.addEventListener('input', render);

// ===== ФОРМА ОБОГРЕВАТЕЛЯ =====
window.openAddModal = () => {
  document.getElementById('modalTitle').textContent = 'Добавить обогреватель';
  document.getElementById('heaterForm').reset();
  document.getElementById('hId').value = '';
  document.getElementById('heaterModal').classList.remove('hidden');
  
  const siteSelect = document.getElementById('hSite');
  siteSelect.innerHTML = '<option value="">-- Выберите объект --</option>';
  Object.values(state.sites).filter(s => !s.deleted).forEach(s => {
    siteSelect.innerHTML += `<option value="${s.id}">${s.name}</option>`;
  });
  updateRoomSelect();
};

window.updateRoomSelect = () => {
  const siteId = document.getElementById('hSite').value;
  const roomSelect = document.getElementById('hRoom');
  roomSelect.innerHTML = '<option value="">-- Выберите помещение --</option>';
  if (!siteId) return;
  Object.values(state.rooms).filter(r => !r.deleted && r.siteId === siteId).forEach(r => {
    roomSelect.innerHTML += `<option value="${r.id}">${r.name}</option>`;
  });
};

window.closeModal = (id) => document.getElementById(id).classList.add('hidden');

document.getElementById('heaterForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('hId').value || crypto.randomUUID();
  const isEdit = !!document.getElementById('hId').value;
  
  const name = document.getElementById('hName').value;
  if(!name) return alert("Введите наименование");

  const payload = {
    id, name,
    invNumber: document.getElementById('hInv').value || null,
    serialNumber: document.getElementById('hSerial').value || null,
    kind: document.getElementById('hKind').value || null,
    voltageV: document.getElementById('hVoltage').value || null,
    powerW: parseInt(document.getElementById('hPower').value) || null,
    heatingElement: document.getElementById('hElement').value || null,
    siteId: document.getElementById('hSite').value || null,
    roomId: document.getElementById('hRoom').value || null,
    manufacturedAt: document.getElementById('hManufactured').value || null,
    expiresAt: document.getElementById('hExpires').value || null,
    status: document.getElementById('hStatus').value,
  };

  if (isEdit) {
    const patch = { ...payload };
    delete patch.id;
    await saveLocalOp({ type: 'heater.update', payload: { id, patch } });
  } else {
    await saveLocalOp({ type: 'heater.create', payload });
  }
  closeModal('heaterModal');
});

// ===== ДЕТАЛИ =====
window.openDetail = (id) => {
  const h = state.heaters[id];
  if (!h) return;
  currentDetailId = id;
  
  const site = h.siteId ? state.sites[h.siteId] : null;
  const room = h.roomId ? state.rooms[h.roomId] : null;
  const siteName = site && !site.deleted ? site.name : '—';
  const roomName = room && !room.deleted ? room.name : '—';

  document.getElementById('detailTitle').textContent = `${h.invNumber || 'Б/Н'} - ${h.name}`;
  document.getElementById('detailGrid').innerHTML = `
    <div class="detail-item"><div class="label">Объект</div><div class="value">${siteName}</div></div>
    <div class="detail-item"><div class="label">Помещение</div><div class="value">${roomName}</div></div>
    <div class="detail-item"><div class="label">Зав. №</div><div class="value">${h.serialNumber || '—'}</div></div>
    <div class="detail-item"><div class="label">Напряжение</div><div class="value">${h.voltageV || '—'} В</div></div>
    <div class="detail-item"><div class="label">Мощность</div><div class="value">${h.powerW || '—'} Вт</div></div>
    <div class="detail-item"><div class="label">Нагревательный элемент</div><div class="value">${h.heatingElement || '—'}</div></div>
    <div class="detail-item"><div class="label">Исполнение</div><div class="value">${getKindText(h.kind)}</div></div>
    <div class="detail-item"><div class="label">Статус</div><div class="value"><span class="badge badge-${h.status}">${getStatusText(h.status)}</span></div></div>
    <div class="detail-item"><div class="label">Дата изготовления</div><div class="value">${h.manufacturedAt || '—'}</div></div>
    <div class="detail-item"><div class="label">Дата вывода</div><div class="value">${h.expiresAt || '—'}</div></div>
  `;

  document.querySelectorAll('#statusButtons button').forEach(btn => btn.classList.remove('active'));
  const activeBtn = Array.from(document.querySelectorAll('#statusButtons button')).find(b => b.getAttribute('onclick').includes(h.status));
  if (activeBtn) activeBtn.classList.add('active');

  document.getElementById('detailModal').classList.remove('hidden');
};

window.quickStatus = async (newStatus) => {
  if (!currentDetailId) return;
  await saveLocalOp({ type: 'heater.update', payload: { id: currentDetailId, patch: { status: newStatus } } });
  openDetail(currentDetailId);
};

window.editFromDetail = () => {
  const h = state.heaters[currentDetailId];
  if (!h) return;
  
  closeModal('detailModal');
  
  document.getElementById('modalTitle').textContent = 'Редактировать обогреватель';
  document.getElementById('heaterForm').reset();
  document.getElementById('hId').value = h.id;
  
  const siteSelect = document.getElementById('hSite');
  siteSelect.innerHTML = '<option value="">-- Выберите объект --</option>';
  Object.values(state.sites).filter(s => !s.deleted).forEach(s => {
    siteSelect.innerHTML += `<option value="${s.id}">${s.name}</option>`;
  });
  
  document.getElementById('hName').value = h.name || '';
  document.getElementById('hInv').value = h.invNumber || '';
  document.getElementById('hSerial').value = h.serialNumber || '';
  document.getElementById('hKind').value = h.kind || 'other';
  document.getElementById('hVoltage').value = h.voltageV || '220';
  document.getElementById('hPower').value = h.powerW || '';
  document.getElementById('hElement').value = h.heatingElement || 'ТЭН';
  document.getElementById('hSite').value = h.siteId || '';
  updateRoomSelect();
  document.getElementById('hRoom').value = h.roomId || '';
  document.getElementById('hManufactured').value = h.manufacturedAt || '';
  document.getElementById('hExpires').value = h.expiresAt || '';
  document.getElementById('hStatus').value = h.status || 'active';
  
  document.getElementById('heaterModal').classList.remove('hidden');
};

window.deleteFromDetail = async () => {
  if (confirm('Удалить обогреватель?')) {
    await saveLocalOp({ type: 'heater.delete', payload: { id: currentDetailId } });
    closeModal('detailModal');
  }
};

// ===== ИСТОРИЯ =====
window.showHistory = async () => {
  if (!currentDetailId) return;
  const listEl = document.getElementById('historyList');
  listEl.innerHTML = '<div style="color:gray;">Загрузка истории...</div>';
  document.getElementById('historyModal').classList.remove('hidden');

  try {
    let allOps = [];
    let afterId = 0;
    let hasMore = true;
    
    while (hasMore) {
      const res = await api.fetchLog(afterId);
      if (res.ops && res.ops.length > 0) {
        for (const opRecord of res.ops) {
          try {
            const parsed = JSON.parse(opRecord.data);
            if (parsed.payload && parsed.payload.id === currentDetailId) {
              allOps.push({
                id: opRecord.id,
                receivedAt: opRecord.received_at,
                type: parsed.op,
                payload: parsed.payload
              });
            }
            afterId = Math.max(afterId, opRecord.id);
          } catch(e) {}
        }
        hasMore = res.hasMore;
      } else { hasMore = false; }
    }
    
    const outbox = await db.getOutbox();
    for (const local of outbox) {
       if (local.payload && local.payload.id === currentDetailId) {
         allOps.push({
           id: 'local',
           receivedAt: local.createdAt || new Date().toISOString(),
           type: local.type,
           payload: local.payload,
           isLocal: true
         });
       }
    }

    if (allOps.length === 0) {
      listEl.innerHTML = '<div style="color:gray;">История пуста</div>';
      return;
    }

    allOps.sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt));

    listEl.innerHTML = allOps.map(op => {
      let actionText = op.type;
      if (op.type === 'heater.create') actionText = 'Создание';
      if (op.type === 'heater.update') actionText = 'Изменение';
      if (op.type === 'heater.delete') actionText = 'Удаление';
      
      let details = '';
      if (op.type === 'heater.update' && op.payload.patch) {
        details = Object.keys(op.payload.patch).map(k => `${k}: ${op.payload.patch[k]}`).join(', ');
      }

      const time = new Date(op.receivedAt).toLocaleString('ru-RU');
      const localMark = op.isLocal ? ' <span style="color:var(--warning); font-size:11px;">(не синхронизировано)</span>' : '';

      return `
        <div style="background:rgba(255,255,255,0.05); padding:10px; border-radius:6px;">
          <div style="font-size:12px; color:gray; margin-bottom:4px;">${time}${localMark}</div>
          <div style="font-weight:bold; color:var(--primary);">${actionText}</div>
          ${details ? `<div style="font-size:13px; color:var(--text-muted); margin-top:4px;">${details}</div>` : ''}
        </div>
      `;
    }).join('');

  } catch (e) {
    listEl.innerHTML = `<div style="color:red;">Ошибка загрузки: ${e.message}</div>`;
  }
};

// ===== ОБЪЕКТЫ =====
window.openAddSiteModal = () => {
  document.getElementById('siteModalTitle').textContent = 'Добавить объект';
  document.getElementById('siteForm').reset();
  document.getElementById('siteId').value = '';
  document.getElementById('siteModal').classList.remove('hidden');
};

window.editSite = (id) => {
  const s = state.sites[id];
  if (!s) return;
  document.getElementById('siteModalTitle').textContent = 'Редактировать объект';
  document.getElementById('siteId').value = s.id;
  document.getElementById('siteName').value = s.name;
  document.getElementById('siteModal').classList.remove('hidden');
};

document.getElementById('siteForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('siteId').value;
  const name = document.getElementById('siteName').value;
  if (!name) return;

  if (id) {
    await saveLocalOp({ type: 'site.rename', payload: { id, name } });
  } else {
    await saveLocalOp({ type: 'site.create', payload: { id: crypto.randomUUID(), name } });
  }
  closeModal('siteModal');
});

window.deleteSite = async (id) => {
  if (confirm('Удалить объект? (Помещения и обогреватели останутся, но потеряют привязку)')) {
    await saveLocalOp({ type: 'site.delete', payload: { id } });
  }
};

// ===== ПОМЕЩЕНИЯ =====
window.openAddRoomModal = () => {
  document.getElementById('roomModalTitle').textContent = 'Добавить помещение';
  document.getElementById('roomForm').reset();
  document.getElementById('roomId').value = '';
  document.getElementById('roomModal').classList.remove('hidden');
  
  const siteSelect = document.getElementById('roomSite');
  siteSelect.innerHTML = '<option value="">-- Выберите объект --</option>';
  Object.values(state.sites).filter(s => !s.deleted).forEach(s => {
    siteSelect.innerHTML += `<option value="${s.id}">${s.name}</option>`;
  });
};

window.editRoom = (id) => {
  const r = state.rooms[id];
  if (!r) return;
  document.getElementById('roomModalTitle').textContent = 'Редактировать помещение';
  document.getElementById('roomId').value = r.id;
  document.getElementById('roomName').value = r.name || '';
  document.getElementById('roomNumber').value = r.number || '';
  document.getElementById('roomKind').value = r.kind || 'wagon';
  
  const siteSelect = document.getElementById('roomSite');
  siteSelect.innerHTML = '<option value="">-- Выберите объект --</option>';
  Object.values(state.sites).filter(s => !s.deleted).forEach(s => {
    siteSelect.innerHTML += `<option value="${s.id}">${s.name}</option>`;
  });
  siteSelect.value = r.siteId || '';
  
  document.getElementById('roomModal').classList.remove('hidden');
};

document.getElementById('roomForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('roomId').value;
  const isEdit = !!id;
  
  const payload = {
    id: id || crypto.randomUUID(),
    siteId: document.getElementById('roomSite').value,
    name: document.getElementById('roomName').value,
    number: document.getElementById('roomNumber').value || null,
    kind: document.getElementById('roomKind').value
  };
  
  if (!payload.siteId || !payload.name) return alert("Заполните обязательные поля");

  if (isEdit) {
    const patch = { ...payload };
    delete patch.id;
    await saveLocalOp({ type: 'room.update', payload: { id: payload.id, patch } });
  } else {
    await saveLocalOp({ type: 'room.create', payload });
  }
  closeModal('roomModal');
});

window.deleteRoom = async (id) => {
  if (confirm('Удалить помещение?')) await saveLocalOp({ type: 'room.delete', payload: { id } });
};

// Статусбар
function updateStatusBar(forceState, message) {
  const el = document.getElementById('statusBar');
  if (!el) return;
  if (forceState === 'offline') el.innerHTML = `🔴 Офлайн`;
  else if (forceState === 'syncing') el.innerHTML = `🟡 Синхронизация...`;
  else if (forceState === 'error') el.innerHTML = `⚠️ Ошибка: ${message}`;
  else el.innerHTML = `🟢 Синхронизировано`;
}