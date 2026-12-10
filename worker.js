export default {
  async fetch(request, env, ctx) {
    // 1. Обработка preflight (CORS) запросов от браузера
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(env) });
    }

    // 2. Проверка источника (защита от вызова с чужих сайтов)
    const origin = request.headers.get('Origin');
    if (origin !== env.ALLOWED_ORIGIN) {
      return new Response('Forbidden: Invalid Origin', { status: 403, headers: corsHeaders(env) });
    }

    // 3. Проверка токена авторизации
    const authToken = request.headers.get('x-auth-token') || request.headers.get('Authorization')?.replace('Bearer ', '');
    if (!authToken || authToken !== env.AUTH_TOKEN) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { 
        status: 401, 
        headers: { ...corsHeaders(env), 'Content-Type': 'application/json' } 
      });
    }

    const url = new URL(request.url);

    // 4. Эндпоинт: ПРИНЯТЬ операции (POST /api/ops)
    if (request.method === 'POST' && url.pathname === '/api/ops') {
      try {
        const { ops } = await request.json();
        const accepted = [];

        for (const op of ops) {
          if (!op.uuid || !op.data) continue;
          
          // Минимальная валидация JSON
          try { JSON.parse(op.data); } catch { continue; }

          // INSERT OR IGNORE гарантирует идемпотентность (дубли по uuid игнорируются)
          await env.DB.prepare(
            "INSERT OR IGNORE INTO operations (uuid, data) VALUES (?, ?)"
          ).bind(op.uuid, op.data).run();

          accepted.push(op.uuid);
        }

        // Получаем текущий максимальный ID в базе
        const { results } = await env.DB.prepare("SELECT MAX(id) AS lastId FROM operations").all();

        return Response.json({ 
          success: true, 
          accepted, 
          lastId: results[0]?.lastId || 0 
        }, { headers: corsHeaders(env) });

      } catch (err) {
        return Response.json({ error: err.message }, { status: 500, headers: corsHeaders(env) });
      }
    }

    // 5. Эндпоинт: ПОЛУЧИТЬ журнал (GET /api/ops?after=X&limit=Y)
    if (request.method === 'GET' && url.pathname === '/api/ops') {
      try {
        const after = parseInt(url.searchParams.get('after') || '0', 10);
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '500', 10), 1000);

        const { results } = await env.DB.prepare(
          "SELECT id, uuid, data, received_at FROM operations WHERE id > ? ORDER BY id LIMIT ?"
        ).bind(after, limit).all();

        return Response.json({
          success: true,
          ops: results,
          hasMore: results.length === limit
        }, { headers: corsHeaders(env) });

      } catch (err) {
        return Response.json({ error: err.message }, { status: 500, headers: corsHeaders(env) });
      }
    }

    return new Response('Not Found', { status: 404, headers: corsHeaders(env) });
  },
};

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-auth-token, Authorization',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json',
  };
}
