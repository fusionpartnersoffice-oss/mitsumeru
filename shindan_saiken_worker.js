/**
 * shindan_saiken_worker.js — 無料ミニ診断ツール「再建フェーズ診断」リード保存 Worker
 * ============================================================
 * Worker名: shindan-saiken-worker
 * デプロイ: `npx wrangler deploy --config shindan_saiken_wrangler.toml`
 *
 * 【必要なSecrets】
 *   ADMIN_KEY … リード一覧取得（/leads・/consults）を保護する共有シークレット
 *   NOTIFY_URL …（任意・board#708）相談の申し込み（ページ・名前・メール・中身）を柴山さんの Gmail へ知らせる Apps Script のウェブアプリのURL。無い間は知らせない
 *
 * 【KV namespace binding】
 *   バインディング変数名: SHINDAN_KV
 *
 * 【エンドポイント】
 *   POST /lead      … 診断結果＋メールアドレスをKVに永続保存（shindan_saiken.html専用）
 *   GET  /leads     … 保存済み診断リード一覧をJSONで返す（?key=ADMIN_KEYが必須）
 *   POST /consult   … 無料相談フォーム（sodan_form.html）の3項目をKVに永続保存
 *   GET  /consults  … 保存済み相談申込み一覧をJSONで返す（?key=ADMIN_KEYが必須）
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);

    if (url.pathname === '/lead' && request.method === 'POST') {
      return handleCreateLead(request, env);
    }
    if (url.pathname === '/leads' && request.method === 'GET') {
      return handleListLeads(request, env);
    }
    if (url.pathname === '/consult' && request.method === 'POST') {
      return handleCreateConsult(request, env, ctx);
    }
    if (url.pathname === '/consults' && request.method === 'GET') {
      return handleListConsults(request, env);
    }
    return jsonRes({ error: 'not found' }, 404);
  },
};

// ===== POST /lead =====
async function handleCreateLead(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return jsonRes({ error: 'invalid JSON' }, 400); }

  const email = String(body.email || '').trim().substring(0, 200);
  const phase = String(body.phase || '').substring(0, 50);
  const badge = String(body.badge || '').substring(0, 100);
  const answers = Array.isArray(body.answers) ? body.answers.slice(0, 20) : [];

  if (!EMAIL_RE.test(email)) {
    return jsonRes({ error: '有効なメールアドレスが必要です' }, 400);
  }

  const now = Date.now();
  const key = 'lead_' + now + '_' + crypto.randomUUID().substring(0, 8);
  const record = { email, phase, badge, answers, createdAt: new Date(now).toISOString() };

  await env.SHINDAN_KV.put(key, JSON.stringify(record));

  return jsonRes({ ok: true });
}

// ===== GET /leads =====
async function handleListLeads(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';

  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
    return jsonRes({ error: 'unauthorized' }, 401);
  }

  const leads = [];
  let cursor;
  do {
    const list = await env.SHINDAN_KV.list({ prefix: 'lead_', cursor });
    for (const k of list.keys) {
      const raw = await env.SHINDAN_KV.get(k.name);
      if (raw) leads.push(JSON.parse(raw));
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);

  leads.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return jsonRes({ count: leads.length, leads });
}

// ===== POST /consult（無料相談フォーム：sodan_form.html） =====
async function handleCreateConsult(request, env, ctx) {
  let body;
  try { body = await request.json(); }
  catch { return jsonRes({ error: 'invalid JSON' }, 400); }

  const name = String(body.name || '').trim().substring(0, 100);
  const email = String(body.email || '').trim().substring(0, 200);
  const message = String(body.message || '').trim().substring(0, 2000);

  if (!name) return jsonRes({ error: 'お名前が必要です' }, 400);
  if (!EMAIL_RE.test(email)) return jsonRes({ error: '有効なメールアドレスが必要です' }, 400);
  if (!message) return jsonRes({ error: 'お困りごとの入力が必要です' }, 400);

  const now = Date.now();
  const key = 'consult_' + now + '_' + crypto.randomUUID().substring(0, 8);
  const record = { name, email, message, createdAt: new Date(now).toISOString() };

  await env.SHINDAN_KV.put(key, JSON.stringify(record));

  // board#708：保存の後で、柴山さんの Gmail へ知らせる（Apps Script・ウェブアプリのURLが合言葉の代わり）。
  // 12/30 11:19 柴山さんの決め：中身（KVに入れたのと同じ切った後の値）も送る。行き先は柴山さんの Apps Script だけ。
  // console・ログに中身を出さない。失敗しても申し込みは受け付ける。NOTIFY_URL が無い間は送らない。
  if (env.NOTIFY_URL) {
    const page = message.startsWith('【職員の声を一緒に読む】') ? 'annai' : 'muryo';
    ctx.waitUntil(
      fetch(env.NOTIFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page, name, email, message }),
        signal: AbortSignal.timeout(10000),
      }).catch(() => {})
    );
  }

  return jsonRes({ ok: true });
}

// ===== GET /consults =====
async function handleListConsults(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';

  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
    return jsonRes({ error: 'unauthorized' }, 401);
  }

  const consults = [];
  let cursor;
  do {
    const list = await env.SHINDAN_KV.list({ prefix: 'consult_', cursor });
    for (const k of list.keys) {
      const raw = await env.SHINDAN_KV.get(k.name);
      if (raw) consults.push(JSON.parse(raw));
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);

  consults.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  return jsonRes({ count: consults.length, consults });
}
