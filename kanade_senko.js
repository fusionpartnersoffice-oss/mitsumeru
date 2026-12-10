// board#618 案の6 4・6-3・7（2026-12-10）：選考の記録（不採用の人）と、不採用から3年の掃除。
// 奏（kanade_app.html）と職員台帳（kanade_roster.html）の両方で読み込む。
// - 置き場：senko_records_YYYY（不採用を決めた年ごと・読み書きとも鍵・期限なし。Worker 786e019）
// - 3年の掃除：開いた時に「今年−3年」「今年−4年」のキーを読み、不採用の日から3年過ぎた人を消す。
//   採用スキャンの「名前を外した結果」に同意している人は、点数と型だけを staff_anon_results へ移してから消す
//   （新しい乱数の番号・施設の種類と役割は「不明」・12/10 設計の決め）
// - 鍵は mitsumeru_scan_access_token（受検者一覧と同じ）
(function () {
  const SYNC_URL = 'https://mitsumeru-sync.fusion-partners-office.workers.dev';
  const TOKEN_KEY = 'mitsumeru_scan_access_token';
  const ANON_KEY = 'staff_anon_results';
  const TEKISEI_INBOX_KEY = 'scan_tekisei_roster';
  // 鍵が無い時に3年の掃除で消した人の「名前を外した結果」を、次に鍵がある時まで端末で待たせる（12/10 08:3x 設計の決め）
  // 中身は staff_anon_results と同じ（乱数の番号・種類・回・受けた日・点数と型・施設の種類・役割・同意の日）。氏名・法人名・事業所名は入れない
  const ANON_PENDING_KEY = 'kanade_anon_pending';
  // 選考の記録を書き始めた年（2026）から3年さかのぼった年。3年過ぎた人は送らないので、これより前の年のキーは作られない
  const FIRST_YEAR = 2023;

  function token() { return (localStorage.getItem(TOKEN_KEY) || '').trim(); }
  function pad(n) { return String(n).padStart(2, '0'); }
  // 時刻（ISO・UTC）を端末の日付にする。日付だけの文字はそのまま
  function localDay(v) {
    const t = String(v || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
    const d = new Date(t.replace(' ', 'T'));
    if (isNaN(d)) return t.slice(0, 10);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function today() { return localDay(new Date().toISOString()); }
  function addYears(day, n) { const y = Number(day.slice(0, 4)) + n; return y + day.slice(4); }
  function isExpired(rejectedAt, now) { return !!rejectedAt && addYears(localDay(rejectedAt), 3) <= (now || today()); }
  function keyOf(rejectedAt) { return 'senko_records_' + localDay(rejectedAt).slice(0, 4); }
  function randomId(prefix) {
    const a = new Uint8Array(12); crypto.getRandomValues(a);
    return prefix + [...a].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  function url(key) { return `${SYNC_URL}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(token())}`; }
  async function get(key) {
    const res = await fetch(url(key), { cache: 'no-store' });
    if (!res.ok) throw new Error('get ' + key + ' ' + res.status);
    const j = await res.json();
    if (!j.value) return { data: [] };
    const v = typeof j.value === 'string' ? JSON.parse(j.value) : j.value;
    return { ...v, data: Array.isArray(v.data) ? v.data : [] };
  }
  async function put(key, doc) {
    const res = await fetch(url(key), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...doc, _ts: Date.now() }) });
    if (!res.ok) throw new Error('put ' + key + ' ' + res.status);
    const j = await res.json().catch(() => null);
    if (!(j && j.ok)) throw new Error('put ' + key + ' not ok');
  }
  // 1人分を入れる・置き換える（senkoId で）。年が変わった時（不採用の日を直した時）は前の年のキーから外す
  async function upsert(rec, prevRejectedAt) {
    if (!token()) throw new Error('no token');
    if (isExpired(rec.rejectedAt)) throw new Error('expired');   // 3年過ぎた人は送らない（端末の送り待ちへ）
    const key = keyOf(rec.rejectedAt);
    if (prevRejectedAt && keyOf(prevRejectedAt) !== key) await remove(rec.senkoId, prevRejectedAt);
    const doc = await get(key);
    const data = doc.data.filter(r => r && r.senkoId !== rec.senkoId);
    data.push(rec);
    await put(key, { data });
  }
  async function remove(senkoId, rejectedAt) {
    if (!token()) throw new Error('no token');
    const key = keyOf(rejectedAt);
    const doc = await get(key);
    if (!doc.data.some(r => r && r.senkoId === senkoId)) return;
    await put(key, { data: doc.data.filter(r => r && r.senkoId !== senkoId) });
  }
  async function readYear(year) { if (!token()) throw new Error('no token'); return (await get('senko_records_' + year)).data; }
  // 受け取り箱（採用スキャン）から、職員台帳か選考の記録へ移した人を抜く（読んでから鍵ありで書く）
  async function removeFromTekiseiInbox(savedAt) {
    if (!savedAt || !token()) return false;
    const doc = await get(TEKISEI_INBOX_KEY);
    if (!doc.data.some(r => r && r.savedAt === savedAt)) return true;
    await put(TEKISEI_INBOX_KEY, { data: doc.data.filter(r => r && r.savedAt !== savedAt) });
    return true;
  }
  function anonRowsFromSenko(rec) {
    const scan = rec.scan;
    if (!scan || !scan.consentAnon) return [];
    return [{ anonId: rec.anonId || randomId('a'), kind: 'tekiseiScan', round: 1, takenAt: localDay(scan.takenAt), scores: scan.scores || {},
      facilityType: '不明', roleClass: '不明', consentAt: scan.consentAnonAt ? localDay(scan.consentAnonAt) : null }];
  }
  function pendingAnon() { try { return JSON.parse(localStorage.getItem(ANON_PENDING_KEY) || '[]'); } catch (e) { return []; } }
  function queueAnon(rows) {
    if (!rows.length) return;
    localStorage.setItem(ANON_PENDING_KEY, JSON.stringify([...pendingAnon(), ...rows]));
  }
  // 送り待ちを送る。送れたと応答の ok で確かめてから、送った分だけ外す
  async function flushAnon() {
    const rows = pendingAnon();
    if (!rows.length || !token()) return 0;
    const cur = await get(ANON_KEY);
    const have = new Set(cur.data.map(r => r && r.anonId));
    await put(ANON_KEY, { data: [...cur.data, ...rows.filter(r => !have.has(r.anonId))] });
    const sent = new Set(rows.map(r => r.anonId));
    localStorage.setItem(ANON_PENDING_KEY, JSON.stringify(pendingAnon().filter(r => !sent.has(r.anonId))));
    return rows.length;
  }
  // 3年の掃除。返り値：{ removed: 消した人数, removedIds: [senkoId] }。鍵が無い時は { skipped: true }
  async function cleanup() {
    if (!token()) return { skipped: true, removed: 0, removedIds: [] };
    try { await flushAnon(); } catch (e) {}
    const now = today();
    const y = Number(now.slice(0, 4));
    const removedIds = [];
    // 1年以上開かなくても残らないよう、FIRST_YEAR から今年−3年まで全部読む（設計 issuecomment-7569614211 の1）
    for (let year = FIRST_YEAR; year <= y - 3; year++) {
      const key = 'senko_records_' + year;
      let doc = await get(key);
      const isExp = r => r && isExpired(r.rejectedAt, now);
      if (!doc.data.some(isExp)) continue;
      // 2重に送らないよう、先に番号（anonId）を記録へ書いて保存する（同じの2）。番号のある人はその番号を使う
      if (doc.data.some(r => isExp(r) && r.scan && r.scan.consentAnon && !r.anonId)) {
        doc = { data: doc.data.map(r => (isExp(r) && r.scan && r.scan.consentAnon && !r.anonId) ? { ...r, anonId: randomId('a') } : r) };
        await put(key, doc);
      }
      const expired = doc.data.filter(isExp);
      const anon = expired.flatMap(anonRowsFromSenko);
      if (anon.length) {
        const cur = await get(ANON_KEY);
        const have = new Set(cur.data.map(r => r && r.anonId));
        const add = anon.filter(r => !have.has(r.anonId));
        if (add.length) await put(ANON_KEY, { data: [...cur.data, ...add] });
      }
      await put(key, { data: doc.data.filter(r => !isExp(r)) });
      expired.forEach(r => removedIds.push(r.senkoId));
    }
    return { removed: removedIds.length, removedIds };
  }
  // board#618 ⑨ 差し戻し2（設計 12/10 09:22）：同意を取り消す時、クラウドの選考の記録に番号（anonId）があれば
  // （3年の掃除が途中で止まった形）、staff_anon_results からその番号の行を全部消してから、記録の番号を外す。
  // 鍵が無い・読めない・消せない時は投げる（呼ぶ側が取り消しを止める）。dates：その人の記録がありうる年（不採用の日・直す前の日）
  async function revokeAnon(senkoId, dates) {
    if (!token()) throw new Error('no token');
    const keys = [...new Set(dates.filter(Boolean).map(keyOf))];
    for (const key of keys) {
      const doc = await get(key);
      const rec = doc.data.find(r => r && r.senkoId === senkoId);
      if (!rec || !rec.anonId) continue;
      const cur = await get(ANON_KEY);
      if (cur.data.some(r => r && r.anonId === rec.anonId)) await put(ANON_KEY, { data: cur.data.filter(r => !(r && r.anonId === rec.anonId)) });
      const { anonId, ...rest } = rec;
      const scan = rest.scan ? { ...rest.scan, consentAnon: false, consentAnonAt: null } : rest.scan;
      await put(key, { data: doc.data.map(r => (r && r.senkoId === senkoId) ? { ...rest, scan } : r) });
    }
  }
  // 読んでから書く物は、1つずつ順に動かす（同時に2人を不採用にした時など、後の書き込みが先の分を上書きしないように・board#618 QA差し戻しの確かめ中に開発が見つけた）
  let _chain = Promise.resolve();
  function serial(fn) {
    return function (...args) {
      const run = _chain.then(() => fn(...args));
      _chain = run.catch(() => {});
      return run;
    };
  }
  window.KanadeSenko = { token, localDay, today, isExpired, keyOf, randomId,
    upsert: serial(upsert), remove: serial(remove), readYear, removeFromTekiseiInbox: serial(removeFromTekiseiInbox),
    cleanup: serial(cleanup), revokeAnon: serial(revokeAnon), anonRowsFromSenko, queueAnon, pendingAnon, flushAnon: serial(flushAnon), get, put, ANON_KEY, ANON_PENDING_KEY, FIRST_YEAR };
})();
