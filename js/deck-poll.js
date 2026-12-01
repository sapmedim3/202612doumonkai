// スライドに埋め込む投票（<section class="slide poll" data-poll="1"> … 管理画面の Q1 に対応）
import {
  init, el, setPhrased, joinUrl, renderQr, renderResults, tally, emptyResult, sortedQuestions,
  doc, collection, query, where, onSnapshot,
} from './common.js';
import { claimAdmin, makeActions } from './actions.js';

export async function setup({ sid, adminKey, pollSlides, onChange }) {
  const { db, uid } = await init({ fatal: false });
  let session = null;
  let answers = {};
  let live = emptyResult(0);
  let current = null; // 表示中の投票スライド
  let watchedQid = null;
  let unsubscribeVotes = null;
  let actions = null;

  if (adminKey && await claimAdmin(db, sid, uid, adminKey)) {
    actions = makeActions(db, sid, () => session, () => answers);
    onSnapshot(doc(db, 'sessions', sid, 'private', 'answers'), (snap) => {
      answers = snap.data() || {};
      refresh();
    }, () => {});
  }

  // 各投票スライドの中身を組み立てる
  const url = joinUrl(sid);
  const parts = new Map();
  for (const slide of pollSlides) {
    const p = {
      kicker: el('p', { class: 'kicker' }),
      question: el('h2', { class: 'poll-q' }),
      chart: el('div', { class: 'poll-chart' }),
      count: el('b'),
      phase: el('span', { class: 'poll-phase' }),
      legend: el('p', { class: 'poll-foot cmp-legend', hidden: true }),
      // 演者の画面にだけ出す「受付を再開」。フォーカスを持たせず、キー操作で誤って押されないようにする
      reopen: el('button', {
        type: 'button', class: 'poll-reopen', tabindex: '-1', hidden: true, text: '受付を再開',
        onmousedown: (e) => e.preventDefault(),
        onclick: (e) => { e.stopPropagation(); e.currentTarget.blur(); reopen(slide); },
      }),
      qr: el('div', { class: 'poll-qr' }),
    };
    renderQr(p.qr, url);
    slide.querySelector('.poll-body').replaceChildren(
      el('div', { class: 'poll-main' }, p.kicker, p.question, p.chart,
        p.foot = el('p', { class: 'poll-foot' }, '回答 ', p.count, ' 人', p.phase), p.legend),
      el('aside', { class: 'poll-join' },
        el('p', { class: 'poll-join-title', text: 'スマートフォンで読み取って回答' }),
        p.qr,
        el('p', { class: 'poll-code' }, 'コード ', el('b', { text: sid })),
        el('p', { class: 'poll-url', text: url.replace(/^https?:\/\//, '') })),
      p.reopen);
    parts.set(slide, p);
  }

  // data-join を付けた要素に、参加用の QR・コード・アドレスを入れる（表紙などに置ける）
  document.querySelectorAll('[data-join]').forEach((box) => {
    const qr = el('div', { class: 'join-qr' });
    renderQr(qr, url);
    box.replaceChildren(
      el('p', { class: 'join-lead', text: box.dataset.join || 'スマートフォンで読み取ってお待ちください' }),
      qr,
      el('p', { class: 'join-code' }, 'コード ', el('b', { text: sid })),
      el('p', { class: 'join-url', text: url.replace(/^https?:\/\//, '') }));
    box.classList.add('join-ready');
  });

  /**
   * 選択肢が多い・質問文が長いときに、図が枠からはみ出さないように詰める。
   * 選択肢の文字はなるべく大きく保ちたいので、次の順に試して、収まったところで止める:
   *   1) 質問文を小さくする（85% → 72%）  2) 行間と棒の太さを詰める  3) 最後に選択肢の文字を小さくする
   */
  const FIT_STEPS = [
    { q: 1, tight: false, c: 1 }, { q: 0.85, tight: false, c: 1 }, { q: 0.72, tight: false, c: 1 },
    { q: 0.72, tight: true, c: 1 },
    ...[0.93, 0.87, 0.8, 0.74, 0.68, 0.62, 0.56, 0.5].map((c) => ({ q: 0.72, tight: true, c })),
  ];
  function fit(slide, p) {
    const baseQ = slide.hasAttribute('data-comparing') ? 40 : 56;
    slide.classList.add('fitting'); // 測っているあいだは文字サイズの変化を即時にする
    for (const step of FIT_STEPS) {
      p.question.style.fontSize = step.q === 1 ? '' : baseQ * step.q + 'px';
      p.question.style.marginBottom = step.q === 1 ? '' : '14px';
      p.chart.classList.toggle('tight', step.tight);
      p.chart.style.fontSize = step.c === 1 ? '' : 30 * step.c + 'px';
      const content = p.chart.firstElementChild;
      if (!content || content.offsetHeight <= p.chart.clientHeight) break;
    }
    void slide.offsetWidth;
    slide.classList.remove('fitting');
  }

  await new Promise((resolve, reject) => {
    onSnapshot(doc(db, 'sessions', sid), (snap) => {
      session = snap.exists() ? snap.data() : null;
      resolve();
      refresh();
    }, reject);
  });

  const questionOf = (slide) => sortedQuestions(session)[Number(slide.dataset.poll) - 1] || null;

  /** ready: 未実施 / open: 受付中 / closed: 締切（表示中）/ done: 実施済みで別の質問に移った */
  function stateOf(q) {
    if (session.activeQid === q.id) return session.phase === 'open' ? 'open' : 'closed';
    return session.results?.[q.id] ? 'done' : 'ready';
  }
  const canReveal = (q) => (answers[q.id] || []).length > 0 && !session.revealed?.[q.id];

  // ---- 比較（data-compare="1"）: 同じ質問の 1 回目と今回の割合を並べる
  const compared = new Set(); // 比較の段を表示済みのスライド
  /** 比較できるときだけ { first, second }（どちらも {counts, n}）を返す */
  function comparisonOf(slide, q) {
    const number = Number(slide.dataset.compare);
    if (!number) return null;
    const other = sortedQuestions(session)[number - 1];
    if (!other || other.id === q.id || other.options.length !== q.options.length) return null;
    const first = session.results?.[other.id];
    const second = session.results?.[q.id];
    // 1 回目・2 回目のどちらかに回答がなければ比較しない
    if (!first?.n || !second?.n) return null;
    return { first, second };
  }
  const share = (r, i) => (r.n ? ((r.counts[i] || 0) / r.n) * 100 : 0);
  const signed = (d) => (d > 0 ? '＋' + d : d < 0 ? '−' + Math.abs(d) : '±0');
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const CMP_MS = 3000; // 1 回目 → 2 回目へ動く時間の既定値（スライドの data-compare-ms で変えられる）
  const CMP_HOLD = 500; // 動き出す前に 1 回目の状態を見せる間
  const compareMs = (slide) => {
    const ms = Number(slide.dataset.compareMs);
    return Number.isFinite(ms) && ms > 0 ? Math.min(Math.max(ms, 200), 15000) : CMP_MS;
  };

  function renderCompare(p, q, { first, second }, duration) {
    const sig = 'compare|' + JSON.stringify([q.options, first, second]);
    if (p.chart.dataset.sig === sig) return; // 同じ内容で描き直すと動きがやり直しになる
    p.chart.dataset.sig = sig;
    p.chart.classList.remove('has-correct');
    const rows = q.options.map((text, i) => {
      const from = share(first, i);
      const to = share(second, i);
      const bar = el('div', { class: 'cmp-bar', style: `width:${from}%` });
      const value = el('b', { text: Math.round(from) });
      // 1 行目: 選択肢名と「1回目 n%　±差」 / 2 行目: 棒と今回の ％
      const row = el('div', { class: 'cmp-row' },
        el('div', { class: 'cmp-label', text }),
        el('div', { class: 'cmp-sub' }, `1回目 ${Math.round(from)}%　`,
          el('span', { class: 'cmp-delta', text: signed(Math.round(to) - Math.round(from)) })),
        el('div', { class: 'cmp-track' }, el('div', { class: 'cmp-ghost', style: `width:${from}%` }), bar),
        el('div', { class: 'cmp-now' }, value, '%'));
      return { row, bar, value, from, to };
    });
    p.chart.replaceChildren(el('div', { class: 'cmp', style: `--cmp-ms:${duration}ms` }, rows.map((r) => r.row)));
    p.legend.replaceChildren(
      el('span', { class: 'cmp-key ghost' }), `1回目　回答 ${first.n} 人`,
      el('span', { class: 'cmp-key now' }), `2回目　回答 ${second.n} 人`);
    // まず 1 回目の状態を少し見せてから、棒と数字を同じ長さ・同じ緩急で 2 回目へ動かす
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2); // CSS 側の cubic-bezier(.65,0,.35,1) に合わせた緩急
    const run = () => {
      if (p.chart.dataset.sig !== sig) return; // 待っているあいだに別の表示に変わった
      const start = performance.now();
      const tick = (now) => {
        if (p.chart.dataset.sig !== sig) return;
        const t = still ? 1 : Math.min(1, (now - start) / duration);
        rows.forEach((r) => { r.value.textContent = Math.round(r.from + (r.to - r.from) * ease(t)); });
        if (t < 1) requestAnimationFrame(tick);
      };
      void p.chart.offsetWidth; // 1 回目の長さを確定させてから動かす（これがないと最初から 2 回目の長さで描かれる）
      p.chart.firstElementChild.classList.add('go');
      rows.forEach((r) => { r.bar.style.width = r.to + '%'; });
      requestAnimationFrame(tick);
    };
    if (still) run(); else setTimeout(run, CMP_HOLD);
  }

  let reopening = false;
  /** 締め切った質問の受付を再開する（管理画面の「受付を再開」と同じ: 票は残り、正解表示は取り消される） */
  async function reopen(slide) {
    if (!actions || reopening || !session) return;
    const q = questionOf(slide);
    if (!q) return;
    const state = stateOf(q);
    if (state !== 'closed' && state !== 'done') return;
    reopening = true;
    try {
      await actions.openQuestion(q.id);
      compared.delete(slide); // 比較も最初からやり直せるようにする
    } catch (err) {
      console.error(err);
    }
    reopening = false;
    refresh();
  }

  function watch(qid) {
    if (qid === watchedQid) return;
    unsubscribeVotes?.();
    unsubscribeVotes = null;
    watchedQid = qid;
    live = emptyResult(0);
    if (!qid) return;
    unsubscribeVotes = onSnapshot(query(collection(db, 'sessions', sid, 'votes'), where('qid', '==', qid)), (snap) => {
      const q = session?.questions?.[qid];
      live = tally(snap, q ? q.options.length : 0);
      refresh();
    }, () => {});
  }

  function refresh() {
    onChange();
    if (!current) return;
    const p = parts.get(current);
    const number = current.dataset.poll;
    if (!session) {
      p.question.textContent = `セッションが見つかりません（${sid}）`;
      return;
    }
    const q = questionOf(current);
    if (!q) {
      current.dataset.phase = 'ready';
      p.kicker.textContent = `Q${number}`;
      p.question.textContent = `Q${number} が管理画面に登録されていません`;
      p.chart.replaceChildren();
      return;
    }
    const state = stateOf(q);
    watch(state === 'ready' ? null : q.id);
    current.dataset.phase = state === 'done' ? 'closed' : state;
    p.kicker.textContent = `Q${number}` + (q.multi ? '　複数選択可' : '');
    setPhrased(p.question, q.text);
    const result = { counts: q.options.map((_, i) => live.counts[i] || 0), n: live.n };
    p.count.textContent = result.n;
    p.phase.textContent = state === 'open' ? '　● 回答受付中'
      : (state === 'ready' ? '' : '　締切' + (q.multi ? '（割合は回答者数に対する値）' : ''));
    p.reopen.hidden = !(actions && (state === 'closed' || state === 'done'));
    const comparison = state === 'open' || state === 'ready' ? null : comparisonOf(current, q);
    if (state === 'open' || state === 'ready') compared.delete(current); // やり直したら比較も最初から
    const comparing = !!comparison && compared.has(current);
    current.toggleAttribute('data-comparing', comparing);
    p.foot.hidden = comparing;
    p.legend.hidden = !comparing;
    if (comparing) {
      p.kicker.textContent = `Q${number}　1回目 → 2回目の変化`;
      renderCompare(p, q, comparison, compareMs(current));
    } else if (state === 'open' && session.hideWhileOpen) {
      p.chart.dataset.sig = '';
      p.chart.classList.remove('has-correct');
      p.chart.replaceChildren(el('p', { class: 'poll-wait', text: '回答受付中… 結果は締切後に表示します' }));
    } else {
      renderResults(p.chart, q.options, result, { type: 'bar', correct: session.revealed?.[q.id] || null });
    }
    fit(current, p);
  }

  return {
    enter(slide) {
      current = parts.has(slide) ? slide : null;
      if (!current) watch(null);
      refresh();
    },
    leave(slide) {
      if (current === slide) current = null;
    },
    /** → キーをこのスライドの投票操作に使ったら true（スライドは進めない） */
    async advance(slide) {
      if (!parts.has(slide) || !session) return false;
      const q = questionOf(slide);
      if (!q) return false;
      const state = stateOf(q);
      if (actions && state === 'ready') await actions.openQuestion(q.id);
      else if (actions && state === 'open') await actions.closeQuestion(q.id);
      else if (actions && state === 'closed' && canReveal(q)) await actions.revealAnswer(q.id);
      else if ((state === 'closed' || state === 'done') && !compared.has(slide) && comparisonOf(slide, q)) {
        compared.add(slide);
        refresh();
      } else return false;
      return true;
    },
    hint(slide) {
      if (!parts.has(slide) || !session) return '';
      const q = questionOf(slide);
      if (!q) return '';
      const state = stateOf(q);
      if (actions && state === 'ready') return '→ 受付開始';
      if (actions && state === 'open') return '→ 締め切る';
      if (actions && state === 'closed' && canReveal(q)) return '→ 正解を表示';
      if ((state === 'closed' || state === 'done') && !compared.has(slide) && comparisonOf(slide, q)) return '→ 1回目と比較';
      return actions ? '→ 次のスライド' : '';
    },
  };
}
