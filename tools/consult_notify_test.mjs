// board#708：shindan_saiken_worker.js の /consult の知らせを、手元だけで試す（本番・Cloudflare へは何も送らない）。
// 使い方：node tools/consult_notify_test.mjs
// wrangler は使わない（入っていない・ダウンロードもしない）。Worker の fetch を node から直接呼び、
// KV は手元の Map、NOTIFY_URL は 127.0.0.1 の偽の窓口に向ける。
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const worker = (await import(pathToFileURL(path.resolve('shindan_saiken_worker.js')).href)).default;

let mode = 'ok';           // ok / 500 / slow / down
const got = [];            // 偽の窓口に届いた本文
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', c => (b += c));
  req.on('end', () => {
    got.push(b);
    if (mode === '500') { res.writeHead(500); res.end('ng'); }
    else if (mode === 'slow') { setTimeout(() => { res.writeHead(200); res.end('ok'); }, 20000); }
    else { res.writeHead(200); res.end('ok'); }
  });
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;

const kv = new Map();
const env = {
  SHINDAN_KV: { put: async (k, v) => kv.set(k, v), get: async k => kv.get(k) ?? null, list: async () => ({ keys: [...kv.keys()].map(name => ({ name })), list_complete: true }) },
  NOTIFY_URL: `http://127.0.0.1:${port}/`,
};

async function apply(message, e = env) {
  const waits = [];
  const ctx = { waitUntil: p => waits.push(p) };
  const t0 = Date.now();
  const res = await worker.fetch(new Request('http://local/consult', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'テスト太郎', email: 'test@example.com', message }),
  }), e, ctx);
  const ms = Date.now() - t0;
  const text = await res.text();
  return { status: res.status, text, ms, waits };
}

let fail = 0;
const check = (ok, label) => { console.log((ok ? 'OK  ' : 'NG  ') + label); if (!ok) fail++; };
const FOUR_KEYS = b => { try { return Object.keys(JSON.parse(b)).sort().join() === 'email,message,name,page'; } catch { return false; } };
// 送った本文の name/email/message が、KV に入った最新の1件と同じか
const SAME_AS_KV = b => { const o = JSON.parse(b); const last = [...kv.values()].at(-1); const r = JSON.parse(last); return o.name === r.name && o.email === r.email && o.message === r.message; };

// 1. 無料相談 → page=muryo
mode = 'ok'; got.length = 0;
let r = await apply('お困りごとです');
await Promise.allSettled(r.waits);
check(r.status === 200 && r.text.includes('"ok":true'), '無料相談：受け付けました（200）');
check(got.length === 1 && JSON.parse(got[0]).page === 'muryo', '無料相談：偽の窓口に1回・page=muryo');
check(FOUR_KEYS(got[0]) && SAME_AS_KV(got[0]), '無料相談：本文の鍵は page,name,email,message の4つだけ・値はKVの物と同じ');

// 2. 案内ページ → page=annai
got.length = 0;
r = await apply('【職員の声を一緒に読む】お困りごとです');
await Promise.allSettled(r.waits);
check(got.length === 1 && JSON.parse(got[0]).page === 'annai', '案内ページ：偽の窓口に1回・page=annai');
check(FOUR_KEYS(got[0]) && SAME_AS_KV(got[0]), '案内ページ：本文の鍵は4つだけ・値はKVの物と同じ');

// 3. 失敗しても受け付ける：500 / 20秒待たせる / 窓口が止まっている
for (const m of ['500', 'slow', 'down']) {
  mode = m;
  const before = kv.size;
  const e = m === 'down' ? { ...env, NOTIFY_URL: 'http://127.0.0.1:1/' } : env;
  r = await apply('お困りごとです', e);
  check(r.status === 200 && r.ms < 2000 && kv.size === before + 1, `窓口が${m}：すぐ受け付けて（${r.ms}ms）KVに保存`);
  const t1 = Date.now();
  const settled = await Promise.race([Promise.allSettled(r.waits).then(() => 'done'), new Promise(x => setTimeout(() => x('timeout'), 15000))]);
  const wait = Date.now() - t1;
  check(settled === 'done', `窓口が${m}：後ろの知らせは終わり、例外を外へ出さない（${wait}ms）`);
  if (m === 'slow') check(wait >= 9500 && wait < 12000, `窓口がslow：10秒で打ち切られた（${wait}ms）`);
}

// 4. NOTIFY_URL が無い間は送らない
mode = 'ok'; got.length = 0;
r = await apply('お困りごとです', { SHINDAN_KV: env.SHINDAN_KV });
check(r.status === 200 && r.waits.length === 0 && got.length === 0, 'NOTIFY_URL が無い：知らせを送らない（今と同じ動き）');

srv.close();
console.log(fail ? `\n${fail}件NG` : '\nすべてOK');
process.exit(fail ? 1 : 0);
