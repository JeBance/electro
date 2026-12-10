// app.js
import { createInitialState, applyOp, getActiveHeatersList } from './reducer.js';
import * as db from './db.js';
import * as api from './api.js';

let state = createInitialState();
let lastServerId = 0;
let isSyncing = false;
let currentTab = 'heaters'; // 'heaters' | 'rooms'
let currentFilter = 'all';

// ===== Инициализация =====
async function init() {
  const token = localStorage.getItem('electro_auth');
  if (!token) {
    document.getElementById('loginScreen').classList.remove('hidden');
    return;
  }
  document.getElementById('mainScreen').classList.remove('hidden');
  
  // Загружаем локальное состояние
  const savedState = await db.loadStateFromDB();
  if (savedState) state = savedState;
  
  lastServerId = await db.getMeta('lastServerId') || 0;
  
  render();
  updateStatusBar();
  
  // Пробуем синхронизироваться при запуске
  if (navigator.onLine) sync();
}

// ===== Синхронизация =====
async function sync() {
  if (isSyncing) return;
  if (!navigator.onLine) return updateStatusBar('offline');

  isSyncing = true;
  updateStatusBar('syncing');

  try {
    // 1. Скачиваем лог
    let hasMore = true;
    while (hasMore) {
      const res = await api.fetchLog(lastServerId);
      if (res.ops && res.ops.length > 0) {
        for (const opRecord of res.ops) {
          const parsed = JSON.parse(opRecord.data);
          applyOp(state, { type: parsed.op, payload: parsed.payload });
          lastServerId = Math.max(lastServerId, opRecord.id);
        }
        hasMore = res.hasMore;
      } else {
        hasMore = false;
      }
    }
    await db.setMeta('lastServerId', lastServerId);

    // 2. Отправляем outbox
    const outbox = await db.getOutbox();
    if (outbox.length > 0) {
      // Отправляем пачками по 50
      for (let i = 0; i < outbox.length; i += 50) {
        const batch = outbox.slice(i, i + 50);
        const res = await api.pushOps(batch);
        if (res.success) {
          await db.clearOutbox(batch.map(b => b.uuid));
        }
      }
      // После отправки скачиваем еще раз, чтобы получить серверные ID для только что отправленных
      const res = await api.fetchLog(lastServerId);
      if (res.ops) {
        for (const opRecord of res.ops) {
          const parsed = JSON.parse(opRecord.data);
          applyOp(state, { type: parsed.op, payload: parsed.payload });
          lastServerId = Math.max(lastServerId, opRecord.id);
        }
        await db.setMeta('lastServerId', lastServerId);
      }
    }

    await db.saveStateToDB(state);
    render();
    updateStatusBar('synced');
  } catch (err) {
    console.error(err);
    updateStatusBar('error', err.message);
  } finally {
    isSyncing = false;
  }
}

// ===== Действия (Логин/Выход) =====
window.login = async () => {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) return;
  // Проверка токена
  try {
    await fetch('https://electro-api.oleg-prudkov.workers.dev/api/ops?after=0&limit=1', {
      headers: { 'x-auth-token': token }
    }).then(r => { if (!r.ok) throw new Error('Неверный токен'); });
    
    localStorage.setItem('electro_auth', token);
    location.reload();
  } catch (e) {
    document.getElementById('loginError').textContent = e.message;
  }
};

window.logout = () => {
  localStorage.removeItem('electro_auth');
  location.reload();
};

// ===== Локальные операции =====
async function saveLocalOp(op) {
  // 1. Сохраняем в базу
  await db.addOpToOutbox(op);
  // 2. Применяем к состоянию в памяти
  applyOp(state, op);
  // 3. Сохраняем снапшот состояния
  await db.saveStateToDB(state);
  // 4. Перерисовываем
  render();
  // 5. Пробуем отправить
  if (navigator.onLine) sync();
}

// ===== UI Рендеринг =====
function render() {
  const tbody = document.getElementById('tableBody');
  const thead = document.getElementById('tableHead');
  tbody.innerHTML = '';
  
  if (currentTab === 'heaters') {
    thead.innerHTML = `<tr><th>Инв. №</th><th>Наименование</th><th>Объект</th><th>Помещение</th><th>Мощность</th><th>Статус</th><th></th></tr>`;
    
    let list = getActiveHeatersList(state);
    
    // Фильтры
    const search = document.getElementById('searchInput').value.toLowerCase();
    if (search) {
      list = list.filter(h => 
        (h.name || '').toLowerCase().includes(search) || 
        (h.invNumber || '').toLowerCase().includes(search) ||
        (h.serialNumber || '').toLowerCase().includes(search)
      );
    }
    if (currentFilter !== 'all') {
      list = list.filter(h => h.status === currentFilter);
    }

    for (const h of list) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="badge" style="background:var(--primary);color:#000">${h.invNumber || '—'}</span></td>
        <td>${h.name}</td>
        <td>${h.siteName}</td>
        <td>${h.roomName}</td>
        <td>${h.powerW ? h.powerW + ' Вт' : '—'}</td>
        <td><span class="badge badge-${h.status}">${getStatusText(h.status)}</span></td>
        <td>
          <button class="btn-icon" onclick="editHeater('${h.id}')">✏️</button>
          <button class="btn-icon" onclick="deleteHeater('${h.id}')">🗑️</button>
        </td>
      `;
      tbody.appendChild(tr);
    }
  } else if (currentTab === 'rooms') {
    thead.innerHTML = `<tr><th>Название</th><th>Тип</th><th>Объект</th><th></th></tr>`;
    
    const rooms = Object.values(state.rooms).filter(r => !r.deleted);
    for (const r of rooms) {
      const site = state.sites[r.siteId];
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${r.name} ${r.number ? `(${r.number})` : ''}</td>
        <td>${getRoomKindText(r.kind)}</td>
        <td>${site ? site.name : '—'}</td>
        <td><button class="btn-icon" onclick="deleteRoom('${r.id}')">🗑️</button></td>
      `;
      tbody.appendChild(tr);
    }
  }
}

// Вспомогательные функции форматирования
function getStatusText(status) {
  const map = { active: 'Активен', repair: 'Ремонт', warehouse: 'Склад', written_off: 'Списан' };
  return map[status] || status;
}
function getRoomKindText(kind) {
  const map = { wagon: 'Вагон', room: 'Комната', building: 'Здание', other: 'Другое' };
  return map[kind] || '—';
}

// ===== UI Обработчики =====
window.switchTab = (tab) => {
  currentTab = tab;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.remove('active'));
  document.getElementById(`tab-${tab}`).classList.add('active');
  render();
};

window.setFilter = (f) => {
  currentFilter = f;
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`filter-${f}`).classList.add('active');
  render();
};

document.getElementById('searchInput')?.addEventListener('input', render);

// Модалка добавления обогревателя
window.openAddModal = () => {
  document.getElementById('modalTitle').textContent = 'Добавить обогреватель';
  document.getElementById('editId').value = '';
  document.getElementById('heaterForm').reset();
  document.getElementById('heaterModal').classList.remove('hidden');
};

window.closeModal = () => {
  document.getElementById('heaterModal').classList.add('hidden');
};

// Сохранение обогревателя из формы
document.getElementById('heaterForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = document.getElementById('editId').value || crypto.randomUUID();
  const isEdit = !!document.getElementById('editId').value;
  
  const payload = {
    id,
    name: document.getElementById('hName').value,
    invNumber: document.getElementById('hInv').value,
    status: document.getElementById('hStatus').value,
    powerW: parseInt(document.getElementById('hPower').value) || null,
    siteId: document.getElementById('hSite').value || null,
    roomId: document.getElementById('hRoom').value || null,
  };

  if (isEdit) {
    await saveLocalOp({ type: 'heater.update', payload: { id, patch: payload } });
  } else {
    await saveLocalOp({ type: 'heater.create', payload });
  }
  closeModal();
});

// Удаление
window.deleteHeater = async (id) => {
  if (confirm('Удалить обогреватель?')) {
    await saveLocalOp({ type: 'heater.delete', payload: { id } });
  }
};

// Статусбар
function updateStatusBar(forceState, message) {
  const el = document.getElementById('statusBar');
  if (!el) return;
  
  if (forceState === 'offline') el.innerHTML = `🔴 Офлайн (изменения сохраняются локально)`;
  else if (forceState === 'syncing') el.innerHTML = `🟡 Синхронизация...`;
  else if (forceState === 'error') el.innerHTML = `⚠️ Ошибка синхронизации: ${message}`;
  else el.innerHTML = `🟢 Онлайн, синхронизировано`;
}

// Запуск
document.addEventListener('DOMContentLoaded', init);
window.addEventListener('online', () => sync());