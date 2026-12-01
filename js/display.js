// 投影画面: QR コードとリアルタイム集計結果を表示する
// URL パラメータ:
//   s=コード（必須）  q=質問ID（その質問に固定。PowerPoint のスライド埋め込み用）
//   chart=bar|pie    theme=dark    qr=0（QR を隠す）
// URL の末尾に #k=管理キー が付いていると、キーボード／クリッカーで進行操作ができる。
import {
  init, params, $, el, setPhrased, showFatal, joinUrl, renderQr, renderResults, tally, emptyResult, safeGet, safeSet,
  doc, collection, query, where, onSnapshot,
} from './common.js';
import { claimAdmin, makeActions } from './actions.js';

const sid = (params.get('s') || '').trim().toUpperCase();
const pinnedQid = params.get('q');
let chartType = params.get('chart') || safeGet('chartType') || 'bar';
let theme = params.get('theme') || safeGet('displayTheme') || 'light';
document.documentElement.dataset.theme = theme;

// 管理キーはアドレスバーに残さない（スクリーンに映り込むのを防ぐ）
let adminKey = new URLSearchParams(location.hash.slice(1)).get('k');
if (adminKey) {
  try { sessionStorage.setItem('displayKey_' + sid, adminKey); } catch { /* 保存できなくても動作する */ }
  history.replaceState(null, '', location.pathname + location.search);
} else {
  try { adminKey = sessionStorage.getItem('displayKey_' + sid); } catch { /* なし */ }
}

const stage = $('#stage');
if (params.get('qr') === '0') stage.classList.add('no-qr');

if (!sid) {
  showFatal('URL にセッションコード（?s=...）がありません。管理画面の「投影画面を開く」から開いてください。');
} else {
  start();
}

async function start() {
  const url = joinUrl(sid);
  renderQr($('#qr'), url);
  $('#join-url').textContent = url.replace(/^https?:\/\//, '');
  $('#join-code').textContent = sid;

  const { db, uid } = await init();
  let session = null;
  let answers = {};
  let result = emptyResult(0);
  let watchedQid = null;
  let unsubscribeVotes = null;
  let actions = null;
  let busy = false;

  // 質問固定の画面（スライド埋め込み用）では進行操作を無効にする
  if (adminKey && !pinnedQid && await claimAdmin(db, sid, uid, adminKey)) {
    actions = makeActions(db, sid, () => session, () => answers);
    onSnapshot(doc(db, 'sessions', sid, 'private', 'answers'), (snap) => {
      answers = snap.data() || {};
      render();
    });
  }

  onSnapshot(doc(db, 'sessions', sid), (snap) => {
    if (!snap.exists()) {
      showFatal('セッションが見つかりません: ' + sid);
      return;
    }
    session = snap.data();
    document.title = (session.title || 'ライブ投票') + ' - 投影画面';
    const qid = pinnedQid || session.activeQid || null;
    if (qid !== watchedQid) watchVotes(qid);
    render();
  });

  function watchVotes(qid) {
    unsubscribeVotes?.();
    unsubscribeVotes = null;
    watchedQid = qid;
    result = emptyResult(0);
    if (!qid) return;
    unsubscribeVotes = onSnapshot(
      query(collection(db, 'sessions', sid, 'votes'), where('qid', '==', qid)),
      (snap) => {
        const q = session?.questions?.[qid];
        result = tally(snap, q ? q.options.length : 0);
        render();
      },
    );
  }

  function render() {
    if (!session) return;
    $('#d-hint').textContent = actions ? (busy ? '処理中…' : `→ キー: ${actions.nextLabel()}`) : '';
    const qid = watchedQid;
    const q = qid && session.questions?.[qid];
    stage.classList.toggle('idle', !q);
    if (!q) {
      $('#join-title').textContent = session.title || 'スマートフォンで読み取って参加';
      return;
    }
    $('#join-title').textContent = 'スマートフォンで読み取って参加';
    const isActive = session.activeQid === qid;
    const open = isActive && session.phase === 'open';
    const counts = q.options.map((_, i) => result.counts[i] || 0);

    setPhrased($('#d-question'), q.text);
    $('#d-count').textContent = result.n;
    $('#d-phase').textContent = (open ? '● 回答受付中' : (isActive && session.phase === 'closed' ? '締切' : ''))
      + (q.multi ? '　複数選択可（割合は回答者数に対する値）' : '');

    const chart = $('#d-chart');
    if (open && session.hideWhileOpen) {
      chart.dataset.sig = '';
      chart.classList.remove('has-correct');
      chart.replaceChildren(el('div', { class: 'd-message', text: '回答受付中…（結果は締切後に表示されます）' }));
    } else {
      renderResults(chart, q.options, { counts, n: result.n }, {
        // 複数選択は合計が 100% にならないため円グラフにしない
        type: q.multi ? 'bar' : chartType,
        correct: session.revealed?.[qid] || null,
      });
    }
  }

  function toggleChart() {
    chartType = chartType === 'bar' ? 'pie' : 'bar';
    safeSet('chartType', chartType);
    render();
  }
  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    safeSet('displayTheme', theme);
    document.documentElement.dataset.theme = theme;
  }
  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }
  async function advance() {
    if (!actions || busy || !session) return;
    busy = true; // 連打による二重操作を防ぐ（処理中のキー入力は無視する）
    render();
    let error = null;
    try {
      await actions.advance();
    } catch (err) {
      error = err;
    }
    busy = false;
    render();
    if (error) $('#d-hint').textContent = '操作に失敗しました: ' + (error.code || error.message);
  }
  $('#btn-chart').addEventListener('click', toggleChart);
  $('#btn-theme').addEventListener('click', toggleTheme);
  $('#btn-full').addEventListener('click', toggleFull);
  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'c' || e.key === 'C') toggleChart();
    else if (e.key === 't' || e.key === 'T') toggleTheme();
    else if (e.key === 'f' || e.key === 'F') toggleFull();
    else if (['ArrowRight', 'PageDown', ' ', 'Enter'].includes(e.key) && actions) {
      e.preventDefault(); // フォーカスの当たったボタンが同時に押されるのも防ぐ
      advance();
    }
  });
}
