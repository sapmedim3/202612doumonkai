// スライド送りの本体。Firebase に依存しないので、投票なし・オフラインでも動く。
//   → / PageDown / Space / Enter / クリック … 次へ（スライド内の段階 → 投票の進行 → 次のスライド）
//   ← / PageUp … 戻る    F … 全画面    Home / End … 最初 / 最後
// 投票を使うときは管理画面の「スライドを開く」から開く（URL に ?s=コード#k=管理キー が付く）。
const params = new URLSearchParams(location.search);
const sid = (params.get('s') || '').trim().toUpperCase();
const stage = document.querySelector('.stage');
const slides = [...document.querySelectorAll('.slide')];
const bar = document.querySelector('.deck-progress i');
const pageNo = document.querySelector('.deck-page');
const hint = document.querySelector('.deck-hint');
const storeKey = 'deckIndex:' + location.pathname + ':' + sid;

// 管理キーはアドレスバーに残さない（スクリーンに映り込むのを防ぐ）
let adminKey = new URLSearchParams(location.hash.slice(1)).get('k');
try {
  if (adminKey) sessionStorage.setItem('deckKey_' + sid, adminKey);
  else adminKey = sessionStorage.getItem('deckKey_' + sid);
} catch { /* 保存できなくても動作する */ }
if (location.hash) history.replaceState(null, '', location.pathname + location.search);

let index = 0;
let busy = false;
let poll = null; // 投票スライドの制御（deck-poll.js）

// 1600x900 の固定キャンバスをウィンドウに合わせて拡大縮小する
function fit() {
  const scale = Math.min(innerWidth / 1600, innerHeight / 900);
  stage.style.transform = `translate(${(innerWidth - 1600 * scale) / 2}px, ${(innerHeight - 900 * scale) / 2}px) scale(${scale})`;
}
addEventListener('resize', fit);
fit();

// ---- スライド内の段階（→ を押すたびに 1 段ずつ進む）
//   class="step"          … DOM の順に 1 つずつ現れて、そのまま残る
//   data-at="2" / "2-4" / "2-" … その段のあいだだけ表示（.swap の中に並べると同じ場所で入れ替わる）
//   data-hl="3" / "3-4"   … その段のあいだだけ強調（class="hl" が付く）
//   data-values="12,48,72" … 段ごとに数字が変わる（なめらかに増減）
//   data-v="20%,48%,72%"  … 段ごとに CSS 変数 --v が変わる（棒の長さなど）
//   data-count="72"       … 表示時に 0 から増える
//   data-cam="none|scale(1.6) translate(-12%,-8%)" … 段ごとに拡大・移動（カメラが寄る動き）。区切りは |
//   data-morph="名前"     … 段やスライドが変わったとき、同じ名前の要素へ位置と大きさがなめらかに移る
//   スライドに data-auto="1-3" … 段 1 に進んだら、段 3 まで自動で続けて再生（間隔は data-auto-ms、既定 1500）
const range = (text) => {
  const m = /^(\d+)(-)?(\d+)?$/.exec(text.trim());
  if (!m) return null;
  return { from: Number(m[1]), until: m[3] ? Number(m[3]) : (m[2] ? Infinity : Number(m[1])) };
};
const list = (text) => text.split(',').map((v) => v.trim());
const plans = new Map();
function planOf(slide) {
  if (plans.has(slide)) return plans.get(slide);
  const plan = { show: [], hl: [], values: [], vars: [], total: 0 };
  const need = (n) => { if (Number.isFinite(n)) plan.total = Math.max(plan.total, n); };
  let auto = 0;
  slide.querySelectorAll('.step, [data-at]').forEach((node) => {
    const r = node.dataset.at ? range(node.dataset.at) : { from: ++auto, until: Infinity };
    if (!r) return;
    plan.show.push({ node, ...r });
    need(r.from); need(r.until);
  });
  slide.querySelectorAll('[data-hl]').forEach((node) => {
    const r = range(node.dataset.hl);
    if (!r) return;
    plan.hl.push({ node, ...r });
    need(r.from); need(r.until);
  });
  slide.querySelectorAll('[data-values], [data-count]').forEach((node) => {
    const values = list(node.dataset.values || node.dataset.count).map(Number);
    plan.values.push({ node, values });
    need(values.length - 1);
  });
  slide.querySelectorAll('[data-v]').forEach((node) => {
    const values = list(node.dataset.v);
    plan.vars.push({ node, values });
    need(values.length - 1);
  });
  plan.cams = [...slide.querySelectorAll('[data-cam]')].map((node) => {
    const values = node.dataset.cam.split('|').map((v) => v.trim());
    need(values.length - 1);
    return { node, values };
  });
  plan.auto = slide.dataset.auto ? range(slide.dataset.auto) : null;
  plan.autoMs = Number(slide.dataset.autoMs) || 1500;
  plans.set(slide, plan);
  return plan;
}

const stepNow = new Map(); // スライドごとの現在の段
const tweens = new WeakMap();
function tweenNumber(node, to, from) {
  const start = performance.now();
  const begin = from ?? Number(node.dataset.now ?? to);
  const id = Symbol('tween');
  tweens.set(node, id);
  const tick = (now) => {
    if (tweens.get(node) !== id) return; // 新しい動きに置き換わった
    const t = Math.min(1, (now - start) / 900);
    const value = begin + (to - begin) * (1 - (1 - t) ** 3);
    node.dataset.now = value;
    node.textContent = Math.round(value);
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---- data-morph: 同じ名前の要素どうしで、位置と大きさをなめらかにつなぐ
// 変化の前後で表示されている要素の位置を測り、複製を前の位置から新しい位置へ飛ばす。
const hiddenByStep = (node) => !!node.closest('.step:not(.shown), [data-at]:not(.shown)');
function boxOf(node) {
  let x = 0;
  let y = 0;
  for (let n = node; n && n !== stage; n = n.offsetParent) { x += n.offsetLeft; y += n.offsetTop; }
  return { x, y, w: node.offsetWidth, h: node.offsetHeight };
}
function morphBoxes() {
  const boxes = new Map();
  slides[index].querySelectorAll('[data-morph]').forEach((node) => {
    if (!hiddenByStep(node) && node.offsetWidth) boxes.set(node.dataset.morph, { node, box: boxOf(node) });
  });
  return boxes;
}
const MORPH_MS = 850;
// 複製は元の場所の外（.stage 直下）に置くので、親から受け継いでいた見た目を要素ごとに写しておく
const COPIED = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'fontFeatureSettings',
  'fontVariantNumeric', 'color', 'textAlign', 'whiteSpace', 'display', 'margin', 'padding', 'background'];
function copyLook(from, to) {
  const computed = getComputedStyle(from);
  COPIED.forEach((p) => { to.style[p] = computed[p]; });
}
function fly(from, to) {
  const a = from.box;
  const b = boxOf(to);
  if (!b.w || !b.h || (from.node === to && a.x === b.x && a.y === b.y && a.w === b.w)) return;
  const clone = to.cloneNode(true);
  clone.querySelectorAll('[data-morph], [data-at], .step').forEach((n) => { n.removeAttribute('data-morph'); n.removeAttribute('data-at'); n.classList.remove('step'); });
  ['data-morph', 'data-at', 'data-hl'].forEach((name) => clone.removeAttribute(name));
  clone.classList.remove('step', 'rise');
  clone.classList.add('morph-clone');
  copyLook(to, clone);
  const originals = to.querySelectorAll('*');
  clone.querySelectorAll('*').forEach((node, i) => copyLook(originals[i], node));
  // offsetWidth は端数を切り捨てるので、1px 広げて文字が折り返すのを防ぐ
  Object.assign(clone.style, { left: b.x + 'px', top: b.y + 'px', width: (b.w + 1) + 'px', height: b.h + 'px' });
  stage.append(clone);
  // 飛んでいるあいだ、本物は隠しておく（前の要素も残像にならないよう隠す）
  const hidden = from.node === to ? [to] : [to, from.node];
  hidden.forEach((n) => { n.style.visibility = 'hidden'; });
  const motion = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : MORPH_MS;
  const anim = clone.animate([
    { transform: `translate(${a.x - b.x}px, ${a.y - b.y}px) scale(${a.w / b.w}, ${a.h / b.h})` },
    { transform: 'none' },
  ], { duration: motion, easing: 'cubic-bezier(.6, 0, .2, 1)' });
  const done = () => {
    clone.remove();
    hidden.forEach((n) => { n.style.visibility = ''; });
  };
  anim.finished.then(done, done);
}
/** change() の前後で data-morph の要素をつなぐ */
function withMorph(change) {
  const before = morphBoxes();
  change();
  if (!before.size) return;
  slides[index].querySelectorAll('[data-morph]').forEach((node) => {
    const from = before.get(node.dataset.morph);
    if (from && !hiddenByStep(node)) fly(from, node);
  });
}

let autoTimer = null;
function applyStep(slide, n, { entering = false, auto = true } = {}) {
  const plan = planOf(slide);
  clearTimeout(autoTimer);
  stepNow.set(slide, n);
  slide.dataset.step = n;
  const within = (r) => r.from <= n && n <= r.until;
  plan.show.forEach((r) => r.node.classList.toggle('shown', within(r)));
  plan.hl.forEach((r) => r.node.classList.toggle('hl', within(r)));
  plan.vars.forEach(({ node, values }) => node.style.setProperty('--v', values[Math.min(n, values.length - 1)]));
  plan.cams.forEach(({ node, values }) => { node.style.transform = values[Math.min(n, values.length - 1)]; });
  plan.values.forEach(({ node, values }) => tweenNumber(node, values[Math.min(n, values.length - 1)], entering ? 0 : undefined));
  // 自動再生の範囲にいるあいだは、合図を待たずに次の段へ進む
  if (auto && plan.auto && n >= plan.auto.from && n < Math.min(plan.auto.until, plan.total)) {
    autoTimer = setTimeout(() => {
      if (slides[index] === slide && stepNow.get(slide) === n) withMorph(() => applyStep(slide, n + 1));
    }, plan.autoMs);
  }
}

function show(i, { allSteps = false } = {}) {
  withMorph(() => {
    const from = slides[index];
    const to = slides[i];
    if (from !== to) {
      from.classList.remove('active');
      poll?.leave(from);
    }
    index = i;
    applyStep(to, allSteps ? planOf(to).total : 0, { entering: true, auto: !allSteps });
    to.classList.add('active');
    poll?.enter(to);
  });
  bar.style.width = (slides.length > 1 ? (i / (slides.length - 1)) * 100 : 100) + '%';
  pageNo.textContent = `${i + 1} / ${slides.length}`;
  try { sessionStorage.setItem(storeKey, String(i)); } catch { /* なし */ }
  updateHint();
}

function updateHint() {
  hint.textContent = busy ? '処理中…' : (poll?.hint(slides[index]) || '');
}

async function next() {
  if (busy) return;
  const slide = slides[index];
  const step = stepNow.get(slide) || 0;
  if (step < planOf(slide).total) {
    withMorph(() => applyStep(slide, step + 1));
    return;
  }
  if (poll) {
    busy = true; // 連打による二重操作を防ぐ
    updateHint();
    let consumed = false;
    try {
      consumed = await poll.advance(slide);
    } catch (err) {
      console.error(err);
    }
    busy = false;
    updateHint();
    if (consumed) return;
  }
  if (index < slides.length - 1) show(index + 1);
}

function prev() {
  if (busy) return;
  const step = stepNow.get(slides[index]) || 0;
  if (step > 0) withMorph(() => applyStep(slides[index], step - 1, { auto: false }));
  else if (index > 0) show(index - 1, { allSteps: true });
}

// クリック（タップ）でも進める。リンクやボタンの上では反応しない
stage.addEventListener('click', (e) => {
  if (e.target.closest('a, button, input, textarea, select, [data-noclick]')) return;
  if (String(getSelection())) return; // 文字を選択しているとき
  next();
});

document.addEventListener('keydown', (e) => {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  if (['ArrowRight', 'PageDown', ' ', 'Enter'].includes(e.key)) { e.preventDefault(); next(); }
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) { e.preventDefault(); prev(); }
  else if (e.key === 'Home') show(0);
  else if (e.key === 'End') show(slides.length - 1, { allSteps: true });
  else if (e.key === 'f' || e.key === 'F') {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }
});

let saved = 0;
try { saved = Number(sessionStorage.getItem(storeKey)) || 0; } catch { /* なし */ }
show(Math.min(saved, slides.length - 1), { allSteps: saved > 0 });

// 投票スライドがあれば、投票機能を後から読み込む（読み込めなくてもスライド自体は動く）
const pollSlides = slides.filter((s) => s.dataset.poll);
if (pollSlides.length) {
  if (!sid) {
    pollSlides.forEach((s) => { s.querySelector('.poll-body').textContent = '投票は未接続です。管理画面の「スライドを開く」から開くと、ここに QR コードと結果が表示されます。'; });
  } else {
    try {
      const mod = await import('./deck-poll.js');
      poll = await mod.setup({ sid, adminKey, pollSlides, onChange: updateHint });
      poll.enter(slides[index]);
      updateHint();
    } catch (err) {
      console.error(err);
      pollSlides.forEach((s) => { s.querySelector('.poll-body').textContent = '投票サーバーに接続できませんでした。通信環境を確認して再読み込みしてください。'; });
    }
  }
}
