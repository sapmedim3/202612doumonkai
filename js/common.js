// 3 画面（参加者 / 管理 / 投影）共通の処理
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth, signInAnonymously, connectAuthEmulator,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore, connectFirestoreEmulator,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

export * from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

export const params = new URLSearchParams(location.search);

export function $(sel, root = document) {
  return root.querySelector(sel);
}

/** 要素を作る小さなヘルパー。文字列は必ず textContent 経由で入れる（XSS 対策）。 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

/**
 * 文章を「区切りのよいところ」でだけ折り返すようにする。
 * 読点・句点・疑問符のあと、かっこの前後で区切り、区切りごとに折り返し禁止のまとまりにする。
 * まとまり 1 つが 1 行より長いときは、その中で通常どおり折り返す。改行（Enter）はそのまま改行になる。
 */
export function setPhrased(node, text) {
  node.classList.add('phrased');
  const lines = String(text ?? '').split('\n');
  node.replaceChildren(...lines.flatMap((line, i) => {
    const parts = line.split(/(?<=[、。，．？！?!）)」』】])|(?=[（(「『【])/).filter(Boolean);
    const spans = parts.map((part) => el('span', { class: 'ph', text: part }));
    return i ? [document.createElement('br'), ...spans] : spans;
  }));
}

export function showFatal(message) {
  document.body.replaceChildren(
    el('main', { class: 'page narrow' }, el('div', { class: 'card notice error', text: message })),
  );
}

let initPromise;
/**
 * Firebase を初期化し匿名サインインする。{ db, uid } を返す。
 * fatal: false にすると、失敗時に画面全体をエラー表示に置き換えず例外だけ投げる（スライド用）。
 */
export function init({ fatal = true } = {}) {
  if (!initPromise) initPromise = doInit(fatal);
  return initPromise;
}

async function doInit(fatal) {
  if (!firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith('YOUR_')) {
    if (fatal) showFatal('Firebase の設定がまだです。js/firebase-config.js に設定値を貼り付けてください（README.md 参照）。');
    throw new Error('firebase config missing');
  }
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  const db = getFirestore(app);
  // 開発用: localhost で localStorage.useEmulator=1 のときだけエミュレータに接続
  if (['localhost', '127.0.0.1'].includes(location.hostname) && safeGet('useEmulator') === '1') {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  try {
    const cred = await signInAnonymously(auth);
    return { db, uid: cred.user.uid };
  } catch (e) {
    if (fatal) showFatal('サーバーに接続できませんでした。通信環境を確認して再読み込みしてください。（' + (e.code || e.message) + '）');
    throw e;
  }
}

export function safeGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
export function safeSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* プライベートモード等では保存しない */ }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 紛らわしい 0/O/1/I を除外
export function randomId(length) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/** このアプリのルートの URL（末尾 / つき）。ページの場所ではなく、このファイルの場所から求める。 */
export function baseUrl() {
  return new URL('../', import.meta.url).href.split(/[?#]/)[0];
}
export function joinUrl(sid) {
  return baseUrl() + '?s=' + encodeURIComponent(sid);
}

/** QR コードを SVG として描画 */
export function renderQr(container, text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  container.innerHTML = qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
}

/** 質問を表示順に並べた配列 [{id, text, options, order}] */
export function sortedQuestions(session) {
  return Object.entries(session?.questions || {})
    .map(([id, q]) => ({ id, ...q }))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

/**
 * 投票スナップショットを集計する。
 * counts: 選択肢ごとの票数 / n: 回答者数（複数選択では counts の合計と一致しない）
 */
export function tally(snapshot, optionCount) {
  const counts = new Array(optionCount).fill(0);
  let n = 0;
  snapshot.forEach((d) => {
    const choices = d.data().choices;
    if (!Array.isArray(choices)) return;
    n += 1;
    for (const c of new Set(choices)) {
      if (Number.isInteger(c) && c >= 0 && c < optionCount) counts[c] += 1;
    }
  });
  return { counts, n };
}

export const emptyResult = (optionCount) => ({ counts: new Array(optionCount).fill(0), n: 0 });

/** 回答が正解と完全一致するか */
export function isCorrect(mine, correct) {
  return mine.length === correct.length && mine.every((c) => correct.includes(c));
}

// 色覚多様性に配慮した配色（Okabe–Ito パレット）
export const COLORS = ['#0072B2', '#E69F00', '#009E73', '#CC79A7', '#56B4E9', '#D55E00', '#F0E442', '#666666'];

const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);

/**
 * 結果を棒グラフまたは円グラフで描画する。
 * result: {counts, n} / mine: 自分が選んだ選択肢番号の配列 / correct: 正解の選択肢番号の配列（表示するときだけ渡す）
 * 割合はすべて「回答者数 n に対する割合」。
 */
export function renderResults(container, options, result, { type = 'bar', mine = null, correct = null } = {}) {
  const { counts, n } = result;
  const sig = type + '|' + JSON.stringify(options);
  if (container.dataset.sig !== sig) {
    container.dataset.sig = sig;
    container.replaceChildren();
    if (type === 'bar') {
      container.append(el('div', { class: 'bars' }, options.map((text, i) =>
        el('div', { class: 'bar-row' },
          el('div', { class: 'bar-label', text }),
          el('div', { class: 'bar-line' },
            el('div', { class: 'bar-track' },
              el('div', { class: 'bar-fill', style: `background:${COLORS[i % COLORS.length]};width:0%` })),
            el('div', { class: 'bar-val' }))))));
    } else {
      container.append(el('div', { class: 'pie-wrap' },
        el('div', { class: 'pie' }),
        el('div', { class: 'legend' }, options.map((text, i) =>
          el('div', { class: 'legend-row' },
            el('span', { class: 'swatch', style: `background:${COLORS[i % COLORS.length]}` }),
            el('span', { class: 'legend-label', text }),
            el('span', { class: 'legend-val' }))))));
    }
  }
  const rowSel = type === 'bar' ? '.bar-row' : '.legend-row';
  const valSel = type === 'bar' ? '.bar-val' : '.legend-val';
  container.classList.toggle('has-correct', !!correct);
  container.querySelectorAll(rowSel).forEach((row, i) => {
    const c = counts[i] || 0;
    row.classList.toggle('mine', !!mine && mine.includes(i));
    row.classList.toggle('correct', !!correct && correct.includes(i));
    row.querySelector(valSel).textContent = `${c}票（${pct(c, n)}%）`;
    if (type === 'bar') row.querySelector('.bar-fill').style.width = (n ? (c / n) * 100 : 0) + '%';
  });
  if (type !== 'bar') container.querySelector('.pie').innerHTML = pieSvg(counts, counts.reduce((a, b) => a + b, 0));
}

function pieSvg(counts, total) {
  const open = '<svg viewBox="-1.05 -1.05 2.1 2.1" role="img" aria-label="円グラフ">';
  if (!total) return open + '<circle r="1" class="pie-empty"/></svg>';
  let angle = -Math.PI / 2;
  let body = '';
  counts.forEach((n, i) => {
    if (!n) return;
    const color = COLORS[i % COLORS.length];
    if (n === total) {
      body += `<circle r="1" fill="${color}"/>`;
      return;
    }
    const sweep = (n / total) * Math.PI * 2;
    const [x1, y1] = [Math.cos(angle), Math.sin(angle)];
    angle += sweep;
    const [x2, y2] = [Math.cos(angle), Math.sin(angle)];
    body += `<path d="M0 0L${x1} ${y1}A1 1 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2} ${y2}Z" fill="${color}" class="slice"/>`;
  });
  return open + body + '</svg>';
}
