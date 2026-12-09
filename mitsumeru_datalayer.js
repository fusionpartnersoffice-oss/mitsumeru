/**
 * mitsumeru_datalayer.js — 保存・複製・テストモード分離の一本化（v10フルモデルチェンジ・2026-07-26）
 *
 * 背景：2026-07-26の一日で、syncToVault・cloudSave・isTestMode・kvPrefixが、Vault連携の
 * 各機能発注のたびに個別に実装・修正され、同じ種類の変更（テストモード対応・エラーの握りつぶし
 * 修正等）を3回作り直す事故が起きた。設計書`ミツメル_フルモデルチェンジ_v10設計_20260726.md`
 * ①DataLayerの統合方針に基づき、保存ロジックをこのファイル1箇所に集約する。
 *
 * 呼び出し元（mitsumeru_private.htmlの朝タブ・随時メモ・夜タブ）は変更しない
 * （開発Bの判断通り、3箇所からの呼び出しは単一障害点解消のための正当な独立トリガー）。
 *
 * 依存（呼び出し時点でグローバルに存在していればよい。このファイルの定義時点では未定義でも可）：
 *   - SYNC_URL（mitsumeru_private.html本体で定義）
 *   - getPrivateToken()（同上）
 *   - targetDate（同上）
 *   - showSyncStatus()（同上・UI表示のため。DataLayerには含めない）
 *   - localDateStr()（mitsumeru_core.js等）
 */

// 原則6（2026-07-26・実装安全原則v2・インシデント再発防止）：
// テストモード時は保存先キーのプレフィックスをprivate_からtest_へ強制的に差し替える。
// 「気をつける」ではなく構造的に本番データへ書き込めなくする。URLパラメータ?testmode=1
// またはlocalStorageフラグで有効化。実機検証時は必ずこれを有効にしてから行うこと。
function isTestMode() {
  try {
    if (new URLSearchParams(location.search).get('testmode') === '1') return true;
  } catch (e) {}
  return localStorage.getItem('mitsumeru_test_mode') === '1';
}
function kvPrefix() { return isTestMode() ? 'test_' : 'private_'; }

if (isTestMode()) {
  console.warn('[テストモード] 保存先はtest_プレフィックスに切り替わっています。本番データへは書き込まれません。');
  window.addEventListener('DOMContentLoaded', () => {
    const banner = document.createElement('div');
    banner.textContent = '🧪 テストモード（test_キーへ書き込み中・本番データは保護されています）';
    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b8860b;color:#fff;text-align:center;font-size:12px;padding:4px;';
    document.body.prepend(banner);
    // UI/UX棚卸しPhase2（2026-07-26・設計発注）：このバナーはposition:fixed;top:0のため、
    // 実際にはヘッダー（position:sticky;top:0）のロゴ部分を覆い隠していた（375px幅で実測：
    // バナー0-42px・ロゴ14-46pxで完全重複）。文言・警告としての目立たせ方は変更せず、
    // バナーの実測高さぶんだけbodyを押し下げて重なりを解消する。狭幅で折返し行数が
    // 変わってもズレないよう、リサイズ時にも再計測する。
    const adjustBodyOffset = () => { document.body.style.paddingTop = banner.offsetHeight + 'px'; };
    adjustBodyOffset();
    window.addEventListener('resize', adjustBodyOffset);
  });
}

// 安全装置①（2026-07-03）：プライベート版はKV側も'private_'（テストモード時は'test_'）
// プレフィックスの専用キー空間を使う。本番mitsumeru_app.htmlと物理的にキーが分離されているため、
// 安全装置②（isProductionHostガード）はこのファイルでは不要。
// board#637（2026-12-09）：まだクラウドへ送れていない端末の記録に「送信待ち」の印を付ける。
// 起動時・「クラウドと同期」の「クラウドに無いので端末も消す」掃除（2026-08-01）は、印の付いた記録を消さずにクラウドへ送る。
// 印は cloudSaveDebounced で付け、cloudSave が成功し、その記録の次の送信が待っていない時に外す。失敗したら残す
const CLOUD_UNSENT_KEY = 'mitsumeru_private_cloud_unsent';
function _cloudUnsentId(type, date) { return kvPrefix() + type + '_' + (date || targetDate); }
function _cloudUnsentLoad() {
  try { const m = JSON.parse(localStorage.getItem(CLOUD_UNSENT_KEY) || '{}'); return (m && typeof m === 'object') ? m : {}; } catch (e) { return {}; }
}
function _cloudUnsentStore(m) {
  try { if (Object.keys(m).length) localStorage.setItem(CLOUD_UNSENT_KEY, JSON.stringify(m)); else localStorage.removeItem(CLOUD_UNSENT_KEY); } catch (e) {}
}
function cloudUnsentMark(type, date) { const m = _cloudUnsentLoad(); m[_cloudUnsentId(type, date)] = Date.now(); _cloudUnsentStore(m); }
function cloudUnsentClear(type, date) { const m = _cloudUnsentLoad(); delete m[_cloudUnsentId(type, date)]; _cloudUnsentStore(m); }
function cloudUnsentHas(type, date) { return !!_cloudUnsentLoad()[_cloudUnsentId(type, date)]; }

// 戻り値：保存できたら true（board#637 で足した。ほかの呼び出し元は戻り値を使わない）。
// opts.keepalive：ページを閉じる時の送り出しで使う（閉じた後も送信を続けさせる）
async function cloudSave(type, data, date, opts) {
  const key = kvPrefix() + type + '_' + (date || targetDate);
  showSyncStatus('saving');
  try {
    const res = await fetch(`${SYNC_URL}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(getPrivateToken())}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({...data, _ts: Date.now()}),
      keepalive: !!(opts && opts.keepalive)
    });
    if (res.ok) {
      if (!_cloudSaveDebounceTimers[type + '_' + (date || targetDate)]) cloudUnsentClear(type, date);
      showSyncStatus('synced');
      return true;
    }
    showSyncStatus('failed');
  } catch(e) {
    showSyncStatus(navigator.onLine ? 'failed' : 'offline');
  }
  return false;
}

// 朝夜タブの自由記述欄は1文字入力ごとにcloudSaveが発火しKV書き込みが過多になるため、
// 入力停止後1.5秒待ってから最後の内容のみ書き込む（localStorageは即時保存のまま変更なし）
const _cloudSaveDebounceTimers = {};
const _cloudSavePending = {};
function cloudSaveDebounced(type, data, date, delay = 1500) {
  const key = type + '_' + (date || targetDate);
  cloudUnsentMark(type, date);
  clearTimeout(_cloudSaveDebounceTimers[key]);
  _cloudSavePending[key] = { type, data, date };
  _cloudSaveDebounceTimers[key] = setTimeout(() => {
    delete _cloudSaveDebounceTimers[key];
    delete _cloudSavePending[key];
    cloudSave(type, data, date);
  }, delay);
}
// board#637：ページを閉じる・隠れる時に、1.5秒を待っている送信をすぐ送る（届かないこともあるので、上の印が本体）
function cloudSaveFlushPending() {
  Object.keys(_cloudSavePending).forEach(key => {
    const p = _cloudSavePending[key];
    clearTimeout(_cloudSaveDebounceTimers[key]);
    delete _cloudSaveDebounceTimers[key];
    delete _cloudSavePending[key];
    cloudSave(p.type, p.data, p.date, { keepalive: true });
  });
}
window.addEventListener('pagehide', cloudSaveFlushPending);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') cloudSaveFlushPending(); });

// 戻り値：保存できたら true、できなければ false（2026-11-16・HbA1cの保存結果を画面に出すため。ほかの呼び出し元は戻り値を使わない）
async function cloudSaveGlobal(type, data) {
  try {
    const res = await fetch(`${SYNC_URL}?key=${encodeURIComponent(kvPrefix() + type + '_global')}&token=${encodeURIComponent(getPrivateToken())}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({...data, _ts: Date.now()})
    });
    return res.ok;
  } catch(e) { return false; }
}

async function cloudSaveFusionOSStatus(data) {
  const date = targetDate || localDateStr(new Date());
  try {
    await fetch(`${SYNC_URL}?key=${encodeURIComponent(kvPrefix() + 'fusionos_status_' + date)}&token=${encodeURIComponent(getPrivateToken())}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({...data, source: 'mitsumeru_private', date, _ts: Date.now()})
    });
  } catch(e) {}
}

async function cloudLoadGlobal(type) {
  try {
    const res = await fetch(`${SYNC_URL}?key=${encodeURIComponent(kvPrefix() + type + '_global')}&token=${encodeURIComponent(getPrivateToken())}`);
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.value) return null;
    return typeof json.value === 'string' ? JSON.parse(json.value) : json.value;
  } catch(e) { return null; }
}

async function cloudLoad(type, date) {
  const key = kvPrefix() + type + '_' + (date || targetDate);
  try {
    const res = await fetch(`${SYNC_URL}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(getPrivateToken())}`);
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.value) return null;
    return typeof json.value === 'string' ? JSON.parse(json.value) : json.value;
  } catch(e) { return null; }
}

// 設計指摘（2026-07-20）：cloudLoad()は「401等の失敗」と「200だがデータが無いだけ」を
// どちらもnullで返すため区別できない。既存のcloudLoad()呼び出し箇所はこの区別を必要としない
// ため契約を変えず、区別が要るforceSyncFromCloud()専用にauthFailedを持つ新関数を用意している。
async function cloudLoadStatus(type, date) {
  const key = kvPrefix() + type + '_' + (date || targetDate);
  try {
    const res = await fetch(`${SYNC_URL}?key=${encodeURIComponent(key)}&token=${encodeURIComponent(getPrivateToken())}`);
    if (res.status === 401) return { ok: false, authFailed: true, value: null };
    if (!res.ok) return { ok: false, authFailed: false, value: null };
    const json = await res.json();
    if (!json.value) return { ok: true, authFailed: false, value: null };
    return { ok: true, authFailed: false, value: typeof json.value === 'string' ? JSON.parse(json.value) : json.value };
  } catch(e) { return { ok: false, authFailed: false, value: null }; }
}

// G連携基盤・G3-Vault：Vault（Google Drive）への複製書き込み。
// 2026-07-26是正：呼び出し元は夜の締め(closeDayHPMP)だけでなく、朝(calcMorning)・
// 随時メモ(saveMemos)からも呼ばれる（単一障害点の解消のため3箇所化。呼び出し元は各関数の
// コメント参照。3箇所とも明示的な完了アクションからの即時呼び出しであり、デバウンスはしない
// ——デバウンスをsaveMorning()側に仕込んだ結果、タブを即座に閉じると発火しない事故が
// 実際に発生したため、単一障害点解消の設計自体をここで確定させている）。
// Secret未設定・OAuth2未セットアップ時はWorker側で無音スキップされる。失敗しても既存機能には一切影響させない。
function syncToVault() {
  // 原則6（2026-07-26・実装安全原則v2）：テストモード中はVaultへの複製も必ずスキップする。
  // KVはtest_プレフィックスで分離済みだが、Vault（Google Drive）は分離の仕組みが無いため、
  // ここで止めない限りテストデータが本物のVaultファイルを上書きしてしまう。
  if (isTestMode()) { console.warn('[テストモード] Vaultへの複製をスキップしました'); return; }
  const date = targetDate || localDateStr(new Date());
  fetch(`${SYNC_URL}/sync-vault`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, token: getPrivateToken() }),
  }).then(async res => {
    // 設計指摘（2026-07-26）：黙って失敗させない。HTTPエラー・レスポンス内のok:false も
    // console.errorへ残す（.catchはネットワーク層の失敗しか捕捉できず、401等のHTTPエラーや
    // {ok:false}レスポンスは今まで完全に握りつぶされていた）。
    let body = null;
    try { body = await res.json(); } catch (e) {}
    if (!res.ok || (body && body.ok === false)) {
      console.error('[syncToVault] Vaultへの複製に失敗しました:', res.status, body);
    }
  }).catch(e => {
    console.error('[syncToVault] Vaultへの複製で通信エラー:', e.message);
  });
}
