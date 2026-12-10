// api.js
const API_URL = 'https://electro-api.oleg-prudkov.workers.dev';

async function fetchWithAuth(endpoint, options = {}) {
  const token = localStorage.getItem('electro_auth');
  if (!token) throw new Error('Нет токена');

  const res = await fetch(`${API_URL}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'x-auth-token': token,
      ...(options.headers || {})
    }
  });

  if (res.status === 401) {
    localStorage.removeItem('electro_auth');
    window.location.reload(); // Выкидываем на экран входа
    throw new Error('Токен недействителен');
  }

  if (!res.ok) throw new Error(`Ошибка сервера: ${res.status}`);
  return res.json();
}

export async function fetchLog(afterId = 0) {
  return fetchWithAuth(`/api/ops?after=${afterId}&limit=500`);
}

export async function pushOps(ops) {
  // Формируем массив для отправки
  const payload = {
    ops: ops.map(o => ({
      uuid: o.uuid,
      data: JSON.stringify({ op: o.type, payload: o.payload })
    }))
  };
  return fetchWithAuth('/api/ops', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}