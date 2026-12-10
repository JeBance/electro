// app.js
import { createInitialState, applyOp, getActiveHeatersList } from './reducer.js';
import * as db from './db.js';
import * as api from './api.js';

let state = createInitialState();
let lastServerId = 0;
let isSyncing = false;
let currentTab = 'heaters';
let currentFilter = 'all';

// Инициализация при загрузке
document.addEventListener('DOMContentLoaded', async () => {
  const token = localStorage.getItem('electro_auth');
  if (!token) {
    document.getElementById('loginScreen').classList.remove('hidden');
    document.getElementById('mainScreen').classList.add('hidden');
    return;
  }
  
  document.getElementById('loginScreen').classList.add('hidden');
  document.getElementById('mainScreen').classList.remove('hidden');
  
  try {
    const savedState = await db.loadStateFromDB();
    if (savedState) state = savedState;
    lastServerId = await db.getMeta('lastServerId') || 0;
  } catch (e) {
    console.error("Ошибка загрузки из БД:", e);
  }
  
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
    // 1. Скачиваем лог
    let hasMore = true;
    while (hasMore) {
      const res = await api.fetchLog(lastServerId);
      if (res.ops && res.ops.length > 0) {
        for (const opRecord of res.ops) {
          try {
            const parsed = JSON.parse(opRecord.data);
            // Проверяем формат: если это старый формат test.html, пропускаем
            if (!parsed.op || !parsed.payload) continue;
            applyOp(state, { type: parsed.op, payload: parsed.payload });
            lastServerId = Math.max(lastServerId, opRecord.id);
          } catch(err) {
            console.warn("Ошибка парсинга операции", opRecord);
          }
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
      const res = await api.pushOps(outbox);
      if (res.success) {
        await db.clearOutbox(outbox.map(b => b.uuid));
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
};

// Логин
window.login = async () => {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) return;
  
  const btn = document.querySelector('#loginScreen button');
  btn.textContent = 'Проверка...';
  btn.disabled = true;

  try {
    const r = await fetch('https://electro-api.oleg-prudkov.workers.dev/api/ops?after=0&limit=1', {
      headers: { 'x-auth-token': token }
    });
    if (!r.ok) throw new Error('Неверный токен');
    localStorage.setItem('electro_auth', token);
    location.reload();
  } catch (e) {
    document.getElementById('loginError').textContent = e.message;
    btn.textContent = 'Войти';
    btn.disabled = false;
  }
};

window.logout = () => {
  localStorage.removeItem('electro_auth');
  location.reload();
};

// Локальные операции
async function saveLocalOp(op) {
  try {
    await db.addOpToOutbox(op);
    applyOp(state, op);
    await db.saveStateToDB(state);
    render();
    if (navigator.onLine) sync();
  } catch (e) {
    console.error("Ошибка при локальном сохранении:", e);
    alert("Ошибка сохранения: " + e.message);
  }
}

// Рендер таблицы
function render() {
  const tbody = document.getElementById('tableBody');
  const thead = document.getElementById('tableHead');
  if(!tbody || !thead) return;
  
  tbody.innerHTML = '';
  
  if (currentTab === 'heaters') {
    thead.innerHTML = `<tr><th>Инв. №</th><th>Наименование</th><th>Мощность</th><th>Статус</th><th></th></tr>`;
    let list = getActiveHeatersList(state);
    
    // Фильтры
    const search = document.getElementById('searchInput').value.toLowerCase();
    if (search) {
      list = list.filter(h => 
        (h.name || '').toLowerCase().includes(search) || 
        (h.invNumber || '').toLowerCase().includes(search)
      );
    }
    if (currentFilter !== 'all') {
      list = list.filter(h => h.status === currentFilter);
    }

    if(list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:gray;">Нет данных</td></tr>`;
    }

    for (const h of list) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td><span class="badge" style="background:var(--primary);color:#000">${h.invNumber || '—'}</span></td>
        <td>${h.name}</td>
        <td>${h.powerW ? h.powerW + ' Вт' : '—'}</td>
        <td><span class="badge badge-${h.status}">${getStatusText(h.status)}</span></td>
        <td>
          <button class="btn-icon" onclick="deleteHeater('${h.id}')">🗑️</button>
        </td>
      `;
      tbody.appendChild(tr);
    }
  } else if (currentTab === 'rooms') {
    // ... (заглушка для комнат)
    thead.innerHTML = `<tr><th>Название</th><th>Тип</th><th>Объект</th></tr>`;
    tbody.innerHTML = `<tr><td colspan="3" style="text-align:center;color:gray;">Раздел в разработке</td></tr>`;
  }
}

function getStatusText(status) {
  const map = { active: 'Активен', repair: 'Ремонт', warehouse: 'Склад', written_off: 'Списан' };
  return map[status] || status;
}

// Вкладки и фильтры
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

// Модалка
window.openAddModal = () => {
  console.log("Открытие модалки");
  document.getElementById('modalTitle').textContent = 'Добавить обогреватель';
  document.getElementById('editId').value = '';
  document.getElementById('heaterForm').reset();
  document.getElementById('heaterModal').classList.remove('hidden');
};

window.closeModal = () => {
  document.getElementById('heaterModal').classList.add('hidden');
};

// Обработка формы
const form = document.getElementById('heaterForm');
if (form) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); // Отменяем перезагрузку страницы
    console.log("Форма отправлена");
    
    const id = crypto.randomUUID();
    const name = document.getElementById('hName').value;
    if(!name) return alert("Введите наименование");

    const payload = {
      id,
      name,
      invNumber: document.getElementById('hInv').value || null,
      status: document.getElementById('hStatus').value,
      powerW: parseInt(document.getElementById('hPower').value) || null,
      siteId: document.getElementById('hSite').value || null,
      roomId: document.getElementById('hRoom').value || null,
    };

    console.log("Сохранение операции:", payload);
    
    // Вызываем сохранение
    await saveLocalOp({ type: 'heater.create', payload });
    
    // Закрываем модалку
    closeModal();
  });
}

window.deleteHeater = async (id) => {
  if (confirm('Удалить обогреватель?')) {
    await saveLocalOp({ type: 'heater.delete', payload: { id } });
  }
};

function updateStatusBar(forceState, message) {
  const el = document.getElementById('statusBar');
  if (!el) return;
  
  if (forceState === 'offline') el.innerHTML = `🔴 Офлайн`;
  else if (forceState === 'syncing') el.innerHTML = `🟡 Синхронизация...`;
  else if (forceState === 'error') el.innerHTML = `⚠️ Ошибка: ${message}`;
  else el.innerHTML = `🟢 Синхронизировано`;
}