/**
 * reducer.js
 * Ядро приложения: применение операций к состоянию.
 * Чистая функция, не зависит от IndexedDB и UI.
 */

export const OP_TYPES = {
  SITE_CREATE: 'site.create',
  SITE_RENAME: 'site.rename',
  SITE_DELETE: 'site.delete',
  
  ROOM_CREATE: 'room.create',
  ROOM_UPDATE: 'room.update',
  ROOM_DELETE: 'room.delete',
  
  HEATER_CREATE: 'heater.create',
  HEATER_UPDATE: 'heater.update',
  HEATER_DELETE: 'heater.delete',
};

/**
 * Создает пустое начальное состояние.
 */
export function createInitialState() {
  return {
    sites: {},   // { [id]: { id, name, deleted } }
    rooms: {},   // { [id]: { id, siteId, name, number, kind, note, deleted } }
    heaters: {}, // { [id]: { id, name, status, kind, invNumber, ... , deleted } }
  };
}

/**
 * Применяет одну операцию к состоянию (мутирует переданный объект state).
 * Для иммутабельности можно клонировать, но для IndexedDB проще мутировать.
 * 
 * @param {Object} state - Текущее состояние { sites, rooms, heaters }
 * @param {Object} op - Операция { type: 'heater.update', payload: { id, patch } }
 * @returns {Object} Обновленное состояние
 */
export function applyOp(state, op) {
  const { type, payload } = op;

  switch (type) {
    // ===== ОБЪЕКТЫ =====
    case OP_TYPES.SITE_CREATE:
      if (!state.sites[payload.id]) {
        state.sites[payload.id] = {
          id: payload.id,
          name: payload.name,
          deleted: false,
        };
      }
      break;

    case OP_TYPES.SITE_RENAME:
      if (state.sites[payload.id]) {
        state.sites[payload.id].name = payload.name;
      }
      break;

    case OP_TYPES.SITE_DELETE:
      if (state.sites[payload.id]) {
        state.sites[payload.id].deleted = true;
      }
      break;

    // ===== ПОМЕЩЕНИЯ =====
    case OP_TYPES.ROOM_CREATE:
      if (!state.rooms[payload.id]) {
        state.rooms[payload.id] = {
          id: payload.id,
          siteId: payload.siteId || null,
          name: payload.name,
          number: payload.number || null,
          kind: payload.kind || null,
          note: payload.note || null,
          deleted: false,
        };
      }
      break;

    case OP_TYPES.ROOM_UPDATE:
      if (state.rooms[payload.id] && !state.rooms[payload.id].deleted) {
        // Применяем только разрешенные поля из patch
        const room = state.rooms[payload.id];
        const allowedFields = ['siteId', 'name', 'number', 'kind', 'note'];
        
        for (const field of allowedFields) {
          if (payload.patch[field] !== undefined) {
            room[field] = payload.patch[field];
          }
        }
      }
      break;

    case OP_TYPES.ROOM_DELETE:
      if (state.rooms[payload.id]) {
        state.rooms[payload.id].deleted = true;
      }
      break;

    // ===== ОБОГРЕВАТЕЛИ =====
    case OP_TYPES.HEATER_CREATE:
      if (!state.heaters[payload.id]) {
        state.heaters[payload.id] = {
          id: payload.id,
          name: payload.name,
          status: payload.status || 'active',
          
          kind: payload.kind || null,
          invNumber: payload.invNumber || null,
          serialNumber: payload.serialNumber || null,
          
          powerW: payload.powerW ?? null,
          voltageV: payload.voltageV || null,
          elements: payload.elements || null,
          heatingElement: payload.heatingElement || null,
          protectionType: payload.protectionType || null,
          
          manufacturedAt: payload.manufacturedAt || null,
          expiresAt: payload.expiresAt || null,
          
          siteId: payload.siteId || null,
          roomId: payload.roomId || null,
          installationNote: payload.installationNote || null,
          
          deleted: false,
        };
      }
      break;

    case OP_TYPES.HEATER_UPDATE:
      if (state.heaters[payload.id] && !state.heaters[payload.id].deleted) {
        const heater = state.heaters[payload.id];
        const allowedFields = [
          'name', 'status', 'kind', 'invNumber', 'serialNumber',
          'powerW', 'voltageV', 'elements', 'heatingElement', 'protectionType',
          'manufacturedAt', 'expiresAt', 'siteId', 'roomId', 'installationNote'
        ];
        
        for (const field of allowedFields) {
          if (payload.patch[field] !== undefined) {
            heater[field] = payload.patch[field];
          }
        }
      }
      break;

    case OP_TYPES.HEATER_DELETE:
      if (state.heaters[payload.id]) {
        state.heaters[payload.id].deleted = true;
      }
      break;

    default:
      console.warn('Неизвестный тип операции:', type, payload);
      break;
  }

  return state;
}

/**
 * Применяет массив операций по порядку.
 */
export function applyOps(state, ops) {
  for (const op of ops) {
    applyOp(state, op);
  }
  return state;
}

/**
 * Возвращает все "живые" обогреватели (не удаленные), 
 * с подтянутыми именами объектов и помещений для отрисовки в UI.
 */
export function getActiveHeatersList(state) {
  return Object.values(state.heaters)
    .filter(h => !h.deleted)
    .map(h => {
      const site = h.siteId ? state.sites[h.siteId] : null;
      const room = h.roomId ? state.rooms[h.roomId] : null;
      
      return {
        ...h,
        siteName: site && !site.deleted ? site.name : '(объект удален)',
        roomName: room && !room.deleted ? room.name : '(помещение удалено)',
      };
    })
    .sort((a, b) => {
      // Сортировка по умолчанию: по инв. номеру (как числа, если возможно), потом по имени
      const invA = parseInt(a.invNumber) || 999999;
      const invB = parseInt(b.invNumber) || 999999;
      if (invA !== invB) return invA - invB;
      return a.name.localeCompare(b.name);
    });
}