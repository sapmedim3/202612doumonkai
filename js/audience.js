// 参加者（聴衆）画面: QR コードから開き、質問に回答する
import {
  init, params, $, el, setPhrased, safeGet, safeSet, renderResults, isCorrect, sortedQuestions,
  doc, setDoc, onSnapshot,
} from './common.js';

const view = $('#view');
const questionNode = (text) => { const node = el('div', { class: 'question-text' }); setPhrased(node, text); return node; };
const sid = (params.get('s') || '').trim().toUpperCase();

if (!sid) {
  showCodeEntry();
} else {
  start();
}

function showCodeEntry() {
  const input = el('input', { type: 'text', placeholder: '例: ABC123', autocapitalize: 'characters', autocomplete: 'off' });
  view.replaceChildren(
    el('h1', { text: 'ライブ投票に参加' }),
    el('form', {
      onsubmit: (e) => {
        e.preventDefault();
        const code = input.value.trim().toUpperCase();
        if (code) location.search = '?s=' + encodeURIComponent(code);
      },
    },
    el('label', { class: 'field' }, 'セッションコード', input),
    el('button', { class: 'primary big', text: '参加する' })),
  );
}

async function start() {
  const { db, uid } = await init();
  let session = null;
  let renderedKey = null; // 同じ状態での再描画（選択中の項目が消える）を防ぐ
  const memoryVotes = {}; // localStorage が使えない環境用
  const pending = {}; // 受付前に選んでおいた選択肢（まだ送信していない）

  const voteKey = (qid) => `vote_${sid}_${qid}_${session.rounds?.[qid] || 0}`;
  /** 自分の回答（選択肢番号の配列）。未回答なら null */
  const myVote = (qid) => {
    const key = voteKey(qid);
    if (memoryVotes[key]) return memoryVotes[key];
    try {
      const v = JSON.parse(safeGet(key));
      return Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };

  onSnapshot(doc(db, 'sessions', sid), (snap) => {
    if (!snap.exists()) {
      view.replaceChildren(el('p', { class: 'status err', text: 'セッションが見つかりません。コードをご確認ください。' }));
      return;
    }
    session = snap.data();
    $('#session-title').textContent = session.title || '';
    document.title = session.title || 'ライブ投票';
    render();
  }, () => {
    view.replaceChildren(el('p', { class: 'status err', text: '接続エラーが発生しました。ページを再読み込みしてください。' }));
  });

  function render() {
    const qid = session.activeQid;
    const q = qid && session.questions?.[qid];
    const phase = q ? session.phase : 'idle';
    // 受付前: これから聞く最初の質問を先に見せる（選べるが、送信はできない）
    const next = phase === 'idle' && session.previewNext !== false
      ? sortedQuestions(session).find((x) => !session.results?.[x.id]) : null;
    const key = JSON.stringify([qid, phase, q, session.rounds?.[qid], session.results?.[qid],
      session.revealed?.[qid], session.audienceResults, next]);
    if (key === renderedKey) return;
    renderedKey = key;

    if (phase === 'open') return renderOpen(qid, q);
    if (phase === 'closed') return renderClosed(qid, q);
    if (next) return renderOpen(next.id, session.questions[next.id], { preview: true });
    view.replaceChildren(
      el('h1', { text: 'まもなく質問が表示されます' }),
      el('p', { class: 'muted', text: 'このままお待ちください。画面は自動で切り替わります。' }),
    );
  }

  function renderOpen(qid, q, { preview = false } = {}) {
    const mine = myVote(qid);
    // 受付前に選んでおいた内容があれば引き継ぐ（番号が選択肢の範囲内のものだけ）
    const picked = mine || (pending[voteKey(qid)] || []).filter((i) => i < q.options.length);
    const sentText = '✓ 回答を送信しました（締切まで変更できます）';
    const status = el('p', { class: 'status ok', role: 'status', text: mine ? sentText : '' });
    const button = el('button', { class: 'primary big', text: mine ? '回答を変更する' : '送信', disabled: true });
    if (preview) {
      button.textContent = 'まだ送信できません';
      status.className = 'status wait';
      status.textContent = '演者の合図があると、送信できるようになります。選んでお待ちください。';
    } else if (!mine && picked.length) {
      button.disabled = false;
      status.className = 'status wait';
      status.textContent = '受付が始まりました。「送信」を押してください。';
    }
    const selected = () => [...form.querySelectorAll('input[name="choice"]:checked')].map((i) => Number(i.value));
    const exclusive = q.multi ? (q.exclusive || []) : [];
    const form = el('form', {
      onchange: (e) => {
        // 排他の選択肢を選んだら他を外し、他を選んだら排他の選択肢を外す
        if (exclusive.length && e.target.name === 'choice' && e.target.checked) {
          const picked = Number(e.target.value);
          form.querySelectorAll('input[name="choice"]').forEach((input) => {
            const i = Number(input.value);
            if (i !== picked && (exclusive.includes(picked) || exclusive.includes(i))) input.checked = false;
          });
        }
        if (!mine) pending[voteKey(qid)] = selected();
        button.disabled = preview || selected().length === 0;
      },
      onsubmit: async (e) => {
        e.preventDefault();
        const choices = selected();
        if (preview || !choices.length) return;
        button.disabled = true;
        status.className = 'status';
        status.textContent = '送信中…';
        try {
          await setDoc(doc(db, 'sessions', sid, 'votes', `${qid}_${uid}`), { qid, uid, choices });
          safeSet(voteKey(qid), JSON.stringify(choices));
          memoryVotes[voteKey(qid)] = choices;
          status.className = 'status ok';
          status.textContent = sentText;
          button.textContent = '回答を変更する';
        } catch (err) {
          status.className = 'status err';
          status.textContent = err.code === 'permission-denied'
            ? '受付が締め切られたため送信できませんでした。'
            : '送信に失敗しました。通信環境を確認してもう一度お試しください。';
        }
        button.disabled = false;
      },
    },
    el('div', { class: 'choices' }, q.options.map((text, i) =>
      el('label', { class: 'choice' },
        el('input', { type: q.multi ? 'checkbox' : 'radio', name: 'choice', value: String(i), checked: picked.includes(i) }),
        el('span', {}, text, exclusive.includes(i) && el('span', { class: 'excl-note', text: '（他と同時には選べません）' }))))),
    button, status);
    view.replaceChildren(
      questionNode(q.text),
      q.multi && el('p', { class: 'hint', text: '複数選択できます（当てはまるものをすべて）' }),
      form);
  }

  function renderClosed(qid, q) {
    const mine = myVote(qid);
    const results = session.results?.[qid];
    const correct = session.revealed?.[qid] || null;
    const nodes = [
      questionNode(q.text),
      el('p', { class: 'status', text: '回答を締め切りました。' }),
    ];
    if (correct && mine) {
      nodes.push(isCorrect(mine, correct)
        ? el('p', { class: 'verdict right', text: '○ 正解です' })
        : el('p', { class: 'verdict wrong', text: '× 不正解です' }));
    }
    if (session.audienceResults !== false && results) {
      const chart = el('div');
      renderResults(chart, q.options, results, { type: 'bar', mine, correct });
      nodes.push(chart, el('p', { class: 'muted small', text: `回答者数 ${results.n} 人` }));
    } else {
      if (mine) nodes.push(el('p', { class: 'muted', text: `あなたの回答: ${mine.map((i) => q.options[i]).join('、')}` }));
      if (correct) nodes.push(el('p', { text: `正解: ${correct.map((i) => q.options[i]).join('、')}` }));
    }
    view.replaceChildren(...nodes);
  }
}
