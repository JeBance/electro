import { createInitialState, applyOp, getActiveHeatersList } from './reducer.js';
import * as db from './db.js';
import * as api from './api.js';

let state = createInitialState();
let lastServerId = 0;
let isSyncing = false;
let currentTab = 'heaters';
let currentFilter = 'all';
let currentDetailId = null;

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
            applyOp(state, { type: parsed.op, payload: parsed.payload });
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
    applyOp(state, op);
    await db.saveStateToDB(state);
    render();
    if (navigator.onLine) sync();
  } catch (e) { alert("Ошибка сохранения: " + e.message); }
}

// Рендер таблицы
function render() {
  const tbody = document.getElementById('tableBody');
  const thead = document.getElementById('tableHead');
  if(!tbody || !thead) return;
  tbody.innerHTML = '';
  
  if (currentTab === 'heaters') {
    thead.innerHTML = `<tr><th>Инв. №</th><th>Наименование</th><th>Объект / Помещение</th><th>Мощность</th><th>Статус</th></tr>`;
    let list = getActiveHeatersList(state);
    const search = document.getElementById('searchInput').value.toLowerCase();
    if (search) list = list.filter(h => (h.name||'').toLowerCase().includes(search) || (h.invNumber||'').toLowerCase().includes(search));
    if (currentFilter !== 'all') list = list.filter(h => h.status === currentFilter);

    if(list.length === 0) tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:gray;">Нет данных</td></tr>`;

    for (const h of list) {
      const tr = document.createElement('tr');
      tr.onclick = (e) => {
        if(e.target.tagName !== 'BUTTON' && e.target.tagName !== 'SPAN') openDetail(h.id);
      };
      const loc = `${h.siteName !== '(объект удален)' ? h.siteName : '—'} / ${h.roomName !== '(помещение удалено)' ? h.roomName : '—'}`;
      tr.innerHTML = `
        <td><span class="badge badge-inv">${h.invNumber || '—'}</span></td>
        <td>${h.name}</td>
        <td>${loc}</td>
        <td>${h.powerW ? h.powerW + ' Вт' : '—'}</td>
        <td><span class="badge badge-${h.status}">${getStatusText(h.status)}</span></td>
      `;
      tbody.appendChild(tr);
    }
  } else if (currentTab === 'rooms') {
    thead.innerHTML = `<tr><th>Объект</th><th>Помещение</th><th>Тип</th><th></th></tr>`;
    const sites = Object.values(state.sites).filter(s => !s.deleted);
    const rooms = Object.values(state.rooms).filter(r => !r.deleted);
    
    if(sites.length === 0) tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;color:gray;">Сначала создайте объект</td></tr>`;
    else {
      for (const s of sites) {
        const trSite = document.createElement('tr');
        trSite.innerHTML = `<td colspan="3" style="font-weight:bold; color:var(--primary);">${s.name}</td>
          <td><button class="btn-icon" onclick="deleteSite('${s.id}')">🗑️</button></td>`;
        tbody.appendChild(trSite);

        const sRooms = rooms.filter(r => r.siteId === s.id);
        if (sRooms.length === 0) tbody.innerHTML += `<tr><td></td><td colspan="3" style="color:gray; font-size:12px;">Нет помещений</td></tr>`;
        for (const r of sRooms) {
          const trRoom = document.createElement('tr');
          trRoom.innerHTML = `
            <td></td><td>${r.name}</td><td>${getRoomKindText(r.kind)}</td>
            <td><button class="btn-icon" onclick="deleteRoom('${r.id}')">🗑️</button></td>
          `;
          tbody.appendChild(trRoom);
        }
      }
    }
  }
}

function getStatusText(s) { return { active: 'Активен', repair: 'Ремонт', warehouse: 'Склад', written_off: 'Списан' }[s] || s; }
function getRoomKindText(k) { return { wagon: 'Вагон', room: 'Комната', building: 'Здание', other: 'Другое' }[k] || '—'; }

// Переключение вкладок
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

// Модалки
window.openAddModal = () => {
  document.getElementById('modalTitle').textContent = 'Добавить обогреватель';
  document.getElementById('heaterForm').reset();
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
  const id = crypto.randomUUID();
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
  await saveLocalOp({ type: 'heater.create', payload });
  closeModal('heaterModal');
});

// Детали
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

  // Подсветка активного статуса
  document.querySelectorAll('#statusButtons button').forEach(btn => btn.classList.remove('active'));
  const activeBtn = Array.from(document.querySelectorAll('#statusButtons button')).find(b => b.getAttribute('onclick').includes(h.status));
  if (activeBtn) activeBtn.classList.add('active');

  document.getElementById('detailModal').classList.remove('hidden');
};

function getKindText(k) { return { oil: 'Радиатор масляный', convector: 'Конвектор', curtain: 'Тепловая завеса', gun: 'Тепловая пушка', other: 'Другое' }[k] || '—'; }

window.quickStatus = async (newStatus) => {
  if (!currentDetailId) return;
  await saveLocalOp({ type: 'heater.update', payload: { id: currentDetailId, patch: { status: newStatus } } });
  openDetail(currentDetailId); // Перерисовываем карточку
};

window.editFromDetail = () => {
  // Временно закрываем детали и открываем форму (в будущем нужно заполнять форму текущими данными)
  closeModal('detailModal');
  alert("Функция редактирования формы в разработке. Используйте быстрое изменение статуса.");
};

window.deleteFromDetail = async () => {
  if (confirm('Удалить обогреватель?')) {
    await saveLocalOp({ type: 'heater.delete', payload: { id: currentDetailId } });
    closeModal('detailModal');
  }
};

// Модалки объектов и помещений
window.openAddSiteModal = () => {
  const name = prompt("Введите название объекта:");
  if (name) saveLocalOp({ type: 'site.create', payload: { id: crypto.randomUUID(), name } });
};
window.deleteSite = async (id) => {
  if (confirm('Удалить объект?')) await saveLocalOp({ type: 'site.delete', payload: { id } });
};
window.openAddRoomModal = () => {
  const sites = Object.values(state.sites).filter(s => !s.deleted);
  if (sites.length === 0) return alert("Сначала создайте объект!");
  const siteName = prompt(`К какому объекту добавить?\n${sites.map((s,i) => `${i+1}. ${s.name}`).join('\n')}\n\nВведите номер:`);
  const siteIndex = parseInt(siteName) - 1;
  if (isNaN(siteIndex) || !sites[siteIndex]) return;
  const name = prompt("Введите название помещения (Вагон 53):");
  if (!name) return;
  saveLocalOp({ type: 'room.create', payload: { id: crypto.randomUUID(), siteId: sites[siteIndex].id, name, kind: 'wagon' } });
};
window.deleteRoom = async (id) => {
  if (confirm('Удалить помещение?')) await saveLocalOp({ type: 'room.delete', payload: { id } });
};

function updateStatusBar(forceState, message) {
  const el = document.getElementById('statusBar');
  if (!el) return;
  if (forceState === 'offline') el.innerHTML = `🔴 Офлайн`;
  else if (forceState === 'syncing') el.innerHTML = `🟡 Синхронизация...`;
  else if (forceState === 'error') el.innerHTML = `⚠️ Ошибка: ${message}`;
  else el.innerHTML = `🟢 Синхронизировано`;
}