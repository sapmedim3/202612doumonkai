// 管理画面: セッション作成、質問の編集、受付開始・締切などの進行操作
import {
  init, params, $, el, showFatal, safeGet, safeSet, randomId, baseUrl, joinUrl,
  renderQr, renderResults, sortedQuestions, tally, emptyResult,
  doc, collection, query, where, getDocs, setDoc, updateDoc, deleteDoc, onSnapshot,
  writeBatch, deleteField, increment, serverTimestamp,
} from './common.js';
import { claimAdmin, makeActions } from './actions.js';

const app = $('#app');
const sid = (params.get('s') || '').trim().toUpperCase();
const STORE_KEY = 'adminSessions';

const loadSaved = () => {
  try { return JSON.parse(safeGet(STORE_KEY) || '[]'); } catch { return []; }
};
const saveSession = (entry) => {
  const list = loadSaved().filter((s) => s.sid !== entry.sid);
  list.unshift(entry);
  safeSet(STORE_KEY, JSON.stringify(list.slice(0, 30)));
};
const forgetSession = (id) => safeSet(STORE_KEY, JSON.stringify(loadSaved().filter((s) => s.sid !== id)));
const adminUrl = (id, key) => `${baseUrl()}admin.html?s=${id}#k=${key}`;

const { db, uid } = await init();
if (sid) runSession(); else runHome();

// ---------------------------------------------------------------- ホーム
function runHome() {
  const title = el('input', { type: 'text', placeholder: '例: 第10回 呼吸器セミナー', maxlength: '80' });
  const error = el('p', { class: 'status err' });
  const saved = loadSaved();
  app.replaceChildren(
    el('h1', { text: 'ライブ投票 - 管理画面' }),
    el('div', { class: 'card' },
      el('h2', { text: '新しいセッションを作成' }),
      el('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          e.submitter.disabled = true;
          try {
            await createSession(title.value.trim() || 'ライブ投票');
          } catch (err) {
            error.textContent = '作成に失敗しました: ' + (err.code || err.message);
            e.submitter.disabled = false;
          }
        },
      },
      el('label', { class: 'field' }, '講演会・セッション名（参加者に表示されます）', title),
      el('button', { class: 'primary', text: '作成する' }), error)),
    saved.length > 0 && el('div', { class: 'card' },
      el('h2', { text: 'このブラウザで作成したセッション' }),
      saved.map((s) => el('p', {},
        el('a', { href: adminUrl(s.sid, s.key), text: `${s.title}（${s.sid}）` })))),
  );
}

async function createSession(title) {
  const id = randomId(6);
  const key = randomId(24);
  await setDoc(doc(db, 'secrets', id), { key }); // 既存コードと衝突した場合はここで失敗する
  await setDoc(doc(db, 'sessions', id, 'admins', uid), { key });
  await setDoc(doc(db, 'sessions', id), {
    title,
    createdAt: serverTimestamp(),
    questions: {},
    activeQid: null,
    phase: 'idle',
    hideWhileOpen: false,
    audienceResults: true,
    previewNext: true,
    results: {},
    rounds: {},
    revealed: {},
  });
  saveSession({ sid: id, title, key });
  location.href = adminUrl(id, key);
}

// ---------------------------------------------------------------- セッション
async function runSession() {
  const sessionRef = doc(db, 'sessions', sid);
  const answersRef = doc(db, 'sessions', sid, 'private', 'answers');
  const votesCol = collection(db, 'sessions', sid, 'votes');
  const key = new URLSearchParams(location.hash.slice(1)).get('k')
    || loadSaved().find((s) => s.sid === sid)?.key;

  if (!(await claimAdmin(db, sid, uid, key))) {
    showFatal('この端末には管理権限がありません。セッション作成時の管理用 URL（#k=... を含むもの）から開いてください。');
    return;
  }

  let session = null;
  let answers = {}; // {qid: [正解の選択肢番号]}（管理者だけが読める）
  let editingQid = null;
  let live = emptyResult(0);
  let watchedQid = null;
  let unsubscribeVotes = null;
  let deleted = false;
  const actions = makeActions(db, sid, () => session, () => answers);

  // --- 静的な骨組み
  const titleEl = el('h1');
  const listEl = el('div');
  const qText = el('textarea', { rows: '2', placeholder: '例: この症例で次に行う検査は？', maxlength: '300' });
  const qOptions = el('textarea', { rows: '6', placeholder: '1 行に 1 つずつ入力\n行頭に * … 正解（任意）\n行頭に ! … 排他（複数選択で、他と同時に選べない選択肢。例: !全く無い）\n例:\n*胸部CT\n気管支鏡\n経過観察' });
  const qMulti = el('input', { type: 'checkbox' });
  const formTitle = el('h2', { text: '質問を追加' });
  const formError = el('p', { class: 'status err' });
  const cancelEdit = el('button', { type: 'button', text: 'キャンセル', hidden: true, onclick: () => setEditing(null) });
  const hideWhileOpen = el('input', { type: 'checkbox', onchange: (e) => updateDoc(sessionRef, { hideWhileOpen: e.target.checked }) });
  const audienceResults = el('input', { type: 'checkbox', onchange: (e) => updateDoc(sessionRef, { audienceResults: e.target.checked }) });
  const previewNext = el('input', { type: 'checkbox', onchange: (e) => updateDoc(sessionRef, { previewNext: e.target.checked }) });
  const deckFile = el('input', { type: 'text', value: safeGet('deckFile') || 'deck.html', style: 'width:14em;display:inline-block;padding:6px 8px', 'aria-label': 'スライドのファイル名' });
  const joinQr = el('div', { class: 'qr-small' });
  const adminQr = el('div', { class: 'qr-small' });
  const fullAdminUrl = key ? adminUrl(sid, key) : null;
  renderQr(joinQr, joinUrl(sid));
  if (fullAdminUrl) renderQr(adminQr, fullAdminUrl);

  app.replaceChildren(
    titleEl,
    el('div', { class: 'card' },
      el('h2', { text: 'スクリーンに映す' }),
      el('div', { class: 'row' },
        el('a', {
          class: 'btn primary', href: '#', target: '_blank', rel: 'noopener', text: 'スライドを開く',
          onclick: (e) => {
            const file = deckFile.value.trim() || 'deck.html';
            // このサイト内の .html ファイルだけを開く
            if (!/^[\w\-]+(\/[\w\-]+)*\.html$/.test(file)) {
              e.preventDefault();
              alert('スライドのファイル名は「talk.html」や「talks/2026.html」のように指定してください。');
              return;
            }
            safeSet('deckFile', file);
            e.currentTarget.href = `${baseUrl()}${file}?s=${sid}` + (key ? `#k=${key}` : '');
          },
        }),
        el('label', { class: 'small muted' }, 'ファイル ', deckFile)),
      el('p', { class: 'small muted', text: 'スライドと投票を 1 つの画面で進めます。Enter・→・クリックで進み、投票のスライドでは同じ合図が「受付開始 → 締切 →（正解表示・比較）」になります。' }),
      el('details', {},
        el('summary', { text: 'スライドを使わないとき（投票だけを映す投影画面）' }),
        el('p', { class: 'small muted', text: 'QR コードと結果だけを映す画面です。→ キーを押すたびに「受付開始 → 締切 → 正解表示 → 次の質問」と進みます。' }),
        el('div', { class: 'row' },
          el('a', { class: 'btn', href: `display.html?s=${sid}` + (key ? `#k=${key}` : ''), target: '_blank', rel: 'noopener', text: '投影画面を開く' }),
          el('a', { class: 'btn', href: `display.html?s=${sid}`, target: '_blank', rel: 'noopener', text: '表示専用の投影画面を開く' })),
        el('p', { class: 'small muted', text: '表示専用の画面は、サブモニターや他の人の PC 用です。キーを押しても進行は変わりません。' }),
        el('div', { class: 'row' },
          el('button', { text: '質問を引っ込めて QR だけの画面に戻す', onclick: () => guard(actions.goIdle) })),
        el('p', { class: 'small muted', text: '投影画面を最初の状態（QR コードのみ）に戻します。受付中の質問は締め切られます。票は消えません。' })),
      el('h2', { text: '本番前の準備', style: 'margin-top:18px' }),
      el('div', { class: 'row' },
        el('button', { text: '講演開始直前の状態に戻す', onclick: () => guard(resetAll) })),
      el('p', { class: 'small muted', text: 'テストで入れた票と結果をすべて消し、どの質問も「受付前」に戻します。質問文・選択肢・設定・QR コードは変わりません。参加者の画面も 1 問目の受付前に戻ります。' }),
      el('div', { class: 'row' },
        el('a', { class: 'btn', href: `print.html?s=${sid}`, target: '_blank', rel: 'noopener', text: '参加者用 QR を印刷' })),
      el('p', { class: 'small muted', text: '受付や席に置く A4 縦 1 枚の案内です（管理用の QR は入りません）。QR はセッションごとに違うので、必ず本番用のセッションで印刷してください。セッションを作り直すと、刷った紙は使えなくなります。' }),
      el('h2', { text: '参加者・設定', style: 'margin-top:18px' }),
      el('p', { class: 'small muted' }, '参加者用 URL: ', el('span', { class: 'url-box', text: joinUrl(sid) })),
      el('details', {},
        el('summary', { text: '参加者用 QR コード' }), joinQr),
      fullAdminUrl && el('details', {},
        el('summary', { text: 'スマートフォンから操作する（管理用 QR）' }),
        el('p', { class: 'small', text: '⚠ この QR / URL を知っている人は誰でも進行操作ができます。スクリーンに映さないでください。' }),
        adminQr,
        el('p', { class: 'url-box', text: fullAdminUrl })),
      el('label', { class: 'check' }, hideWhileOpen, '回答受付中は投影画面の結果を隠す（締切後に表示。他の人の回答に引きずられるのを防ぎます）'),
      el('label', { class: 'check' }, audienceResults, '締切後、参加者のスマートフォンにも結果を表示する'),
      el('label', { class: 'check' }, previewNext, '受付を始める前から、最初の質問を参加者のスマートフォンに見せる（選べるが、受付開始まで送信はできない）')),
    listEl,
    el('div', { class: 'card' },
      formTitle,
      el('form', { onsubmit: (e) => { e.preventDefault(); guard(saveQuestion); } },
        el('label', { class: 'field' }, '質問文', qText),
        el('label', { class: 'field' }, '選択肢（2〜8 個。行頭に * で正解、! で排他）', qOptions),
        el('label', { class: 'check' }, qMulti, '複数選択を許可する（当てはまるものをすべて選ぶ形式）'),
        el('div', { class: 'row' }, el('button', { class: 'primary', text: '保存' }), cancelEdit),
        formError)),
    el('div', { class: 'card' },
      el('h2', { text: 'データ' }),
      el('div', { class: 'row' },
        el('button', { text: '結果を CSV で保存', onclick: () => guard(exportCsv) }),
        el('span', { class: 'spacer' }),
        el('button', { class: 'danger', text: 'このセッションを削除', onclick: () => guard(deleteSession) })),
      el('p', { class: 'small muted', text: 'CSV は集計値のみ（個々の回答者を識別する情報は含みません）。' })),
    el('p', { class: 'small muted' }, el('a', { href: 'admin.html', text: '← セッション一覧に戻る' })),
  );

  onSnapshot(sessionRef, (snap) => {
    if (deleted) return;
    if (!snap.exists()) {
      showFatal('セッションが見つかりません: ' + sid);
      return;
    }
    session = snap.data();
    titleEl.textContent = `${session.title}（コード: ${sid}）`;
    document.title = session.title + ' - 管理画面';
    hideWhileOpen.checked = !!session.hideWhileOpen;
    audienceResults.checked = session.audienceResults !== false;
    previewNext.checked = session.previewNext !== false;
    if (session.activeQid !== watchedQid) watchVotes(session.activeQid);
    renderList();
  });
  onSnapshot(answersRef, (snap) => {
    answers = snap.data() || {};
    if (session) renderList();
  }, () => {});

  function watchVotes(qid) {
    unsubscribeVotes?.();
    unsubscribeVotes = null;
    watchedQid = qid;
    live = emptyResult(0);
    if (!qid) return;
    unsubscribeVotes = onSnapshot(query(votesCol, where('qid', '==', qid)), (snap) => {
      const q = session?.questions?.[qid];
      live = tally(snap, q ? q.options.length : 0);
      renderList();
    }, () => {});
  }

  /** 操作の失敗をユーザーに知らせる共通ラッパー */
  async function guard(fn, ...args) {
    try {
      await fn(...args);
    } catch (err) {
      alert('操作に失敗しました: ' + (err.code || err.message));
    }
  }

  // --- 質問一覧
  function renderList() {
    const questions = sortedQuestions(session);
    if (questions.length === 0) {
      listEl.replaceChildren(el('div', { class: 'card muted', text: 'まだ質問がありません。下のフォームから追加してください。' }));
      return;
    }
    listEl.replaceChildren(...questions.map((q, index) => {
      const active = session.activeQid === q.id;
      const open = active && session.phase === 'open';
      const closed = active && session.phase === 'closed';
      const correct = answers[q.id] || [];
      const revealed = !!session.revealed?.[q.id];
      const result = active
        ? { counts: q.options.map((_, i) => live.counts[i] || 0), n: live.n }
        : session.results?.[q.id];
      const chart = el('div');
      // 管理画面では正解を常に表示する（参加者・投影画面には「正解を表示」まで出ない）
      if (result) renderResults(chart, q.options, result, { type: 'bar', correct: correct.length ? correct : null });
      return el('div', { class: 'card q-item' + (active ? ' active' : '') },
        el('div', { class: 'q-head' },
          el('div', { class: 'q-title', text: `Q${index + 1}. ${q.text}` }),
          q.multi && el('span', { class: 'badge', text: '複数選択' }),
          open && el('span', { class: 'badge open', text: '受付中' }),
          closed && el('span', { class: 'badge closed', text: revealed ? '正解表示中' : '締切・表示中' }),
          result && el('span', { class: 'badge', text: `${result.n} 人` })),
        result ? chart : el('ol', { class: 'q-options' }, q.options.map((o, i) =>
          el('li', { class: [correct.includes(i) && 'correct', q.multi && (q.exclusive || []).includes(i) && 'exclusive'].filter(Boolean).join(' ') || null, text: o }))),
        el('div', { class: 'row' },
          open
            ? el('button', { class: 'primary', text: '締め切る', onclick: () => guard(actions.closeQuestion, q.id) })
            : el('button', { class: 'primary', text: closed ? '受付を再開' : '受付開始', onclick: () => guard(actions.openQuestion, q.id) }),
          active && correct.length > 0 && !revealed
            && el('button', { class: 'primary', text: '正解を表示', onclick: () => guard(actions.revealAnswer, q.id) }),
          el('span', { class: 'spacer' }),
          el('button', { text: '↑', title: '上へ', disabled: index === 0, onclick: () => guard(swap, q, questions[index - 1]) }),
          el('button', { text: '↓', title: '下へ', disabled: index === questions.length - 1, onclick: () => guard(swap, q, questions[index + 1]) }),
          el('button', { text: '編集', onclick: () => setEditing(q.id) }),
          el('button', { text: 'スライド用URL', title: 'この質問に固定した投影画面の URL をコピー', onclick: (e) => copySlideUrl(q.id, e.target) }),
          el('button', { text: '票をリセット', onclick: () => guard(resetVotes, q.id) }),
          el('button', { class: 'danger', text: '削除', onclick: () => guard(deleteQuestion, q.id) })));
    }));
  }

  // --- データ操作
  async function deleteDocs(docs) {
    for (let i = 0; i < docs.length; i += 400) {
      const batch = writeBatch(db);
      docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  }

  async function resetVotes(qid) {
    if (!confirm('この質問の票をすべて削除します。よろしいですか？')) return;
    await deleteDocs((await getDocs(query(votesCol, where('qid', '==', qid)))).docs);
    await updateDoc(sessionRef, {
      [`results.${qid}`]: deleteField(),
      [`revealed.${qid}`]: deleteField(),
      [`rounds.${qid}`]: increment(1), // 参加者側の「回答済み」表示もリセットされる
    });
  }

  /** 質問と設定は残したまま、票・結果・進行状態をすべて消す（テスト後、本番前に使う） */
  async function resetAll() {
    if (!confirm('すべての質問の票と結果を消し、講演開始直前の状態に戻します。質問文・選択肢・設定は残ります。よろしいですか？')) return;
    // 先に受付を止めてから票を消す（消している最中に新しい票が入らないように）
    await updateDoc(sessionRef, { activeQid: null, phase: 'idle' });
    await deleteDocs((await getDocs(votesCol)).docs);
    const update = { activeQid: null, phase: 'idle', results: {}, revealed: {} };
    // 参加者の端末に残っている「回答済み」の記録も無効にする
    for (const qid of Object.keys(session.questions || {})) update[`rounds.${qid}`] = increment(1);
    await updateDoc(sessionRef, update);
  }

  async function deleteQuestion(qid) {
    if (!confirm('この質問と集まった票を削除します。よろしいですか？')) return;
    const update = {
      [`questions.${qid}`]: deleteField(),
      [`results.${qid}`]: deleteField(),
      [`revealed.${qid}`]: deleteField(),
      [`rounds.${qid}`]: deleteField(),
    };
    if (session.activeQid === qid) Object.assign(update, { activeQid: null, phase: 'idle' });
    await updateDoc(sessionRef, update);
    await setDoc(answersRef, { [qid]: deleteField() }, { merge: true });
    await deleteDocs((await getDocs(query(votesCol, where('qid', '==', qid)))).docs);
    if (editingQid === qid) setEditing(null);
  }

  async function deleteSession() {
    if (!confirm(`セッション「${session.title}」と、すべての質問・票を完全に削除します。元に戻せません。よろしいですか？`)) return;
    deleted = true;
    unsubscribeVotes?.();
    await deleteDocs((await getDocs(votesCol)).docs);
    await deleteDoc(answersRef);
    await deleteDoc(sessionRef);
    await deleteDoc(doc(db, 'secrets', sid));
    const admins = (await getDocs(collection(db, 'sessions', sid, 'admins'))).docs;
    await deleteDocs(admins.filter((d) => d.id !== uid));
    await deleteDoc(doc(db, 'sessions', sid, 'admins', uid)); // 自分の管理者登録は最後に消す
    forgetSession(sid);
    location.href = 'admin.html';
  }

  async function exportCsv() {
    const snap = await getDocs(votesCol);
    const cell = (v) => {
      let s = String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 表計算ソフトで数式として実行されるのを防ぐ
      return '"' + s.replaceAll('"', '""') + '"';
    };
    const rows = [['質問番号', '質問文', '形式', '選択肢', '正解', '票数', '回答者数', '割合(%)']];
    sortedQuestions(session).forEach((q, index) => {
      const { counts, n } = tally({ forEach: (f) => snap.docs.filter((d) => d.data().qid === q.id).forEach(f) }, q.options.length);
      q.options.forEach((option, i) => rows.push([
        `Q${index + 1}`, q.text, q.multi ? '複数選択' : '単一選択', option,
        (answers[q.id] || []).includes(i) ? '○' : '', counts[i], n,
        n ? ((counts[i] / n) * 100).toFixed(1) : '',
      ]));
    });
    const csv = '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n'); // BOM 付き（Excel で文字化けしない）
    const link = el('a', {
      href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })),
      download: `poll_${sid}_${new Date().toISOString().slice(0, 10)}.csv`,
    });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  async function swap(a, b) {
    await updateDoc(sessionRef, {
      [`questions.${a.id}.order`]: b.order,
      [`questions.${b.id}.order`]: a.order,
    });
  }

  async function copySlideUrl(qid, button) {
    const url = `${baseUrl()}display.html?s=${sid}&q=${qid}`;
    try {
      await navigator.clipboard.writeText(url);
      const original = button.textContent;
      button.textContent = 'コピーしました';
      setTimeout(() => { button.textContent = original; }, 1500);
    } catch {
      prompt('この URL をコピーしてください', url);
    }
  }

  // --- 質問フォーム
  function setEditing(qid) {
    editingQid = qid;
    const q = qid && session.questions[qid];
    const correct = (qid && answers[qid]) || [];
    formTitle.textContent = q ? '質問を編集' : '質問を追加';
    cancelEdit.hidden = !q;
    qText.value = q ? q.text : '';
    qOptions.value = q ? q.options.map((o, i) => (correct.includes(i) ? '*' : '') + ((q.exclusive || []).includes(i) ? '!' : '') + o).join('\n') : '';
    qMulti.checked = !!q?.multi;
    formError.textContent = '';
    if (q) qText.focus();
  }

  async function saveQuestion() {
    const text = qText.value.trim();
    const lines = qOptions.value.split('\n').map((s) => s.trim()).filter(Boolean);
    const correct = [];
    const options = [];
    const exclusive = [];
    for (const line of lines) {
      const marks = line.match(/^[*＊!！\s]*/)[0]; // 行頭の記号: * = 正解、! = 排他
      const option = line.slice(marks.length).trim();
      if (!option) continue;
      if (/[*＊]/.test(marks)) correct.push(options.length);
      if (/[!！]/.test(marks)) exclusive.push(options.length);
      options.push(option);
    }
    const multi = qMulti.checked;
    formError.textContent = '';
    if (!text) { formError.textContent = '質問文を入力してください。'; return; }
    if (options.length < 2 || options.length > 8) { formError.textContent = '選択肢は 2〜8 個にしてください。'; return; }
    if (!multi && correct.length > 1) { formError.textContent = '単一選択の質問では、正解（*）は 1 つだけにしてください。'; return; }
    if (!multi && exclusive.length) { formError.textContent = '排他（!）は複数選択の質問でだけ使えます。「複数選択を許可する」にチェックするか、! を外してください。'; return; }
    if (exclusive.some((i) => correct.includes(i)) && correct.length > 1) { formError.textContent = '排他（!）の選択肢は他と同時に選べないため、他の選択肢と一緒に正解にはできません。'; return; }
    const existing = editingQid && session.questions[editingQid];
    if (existing && existing.options.length !== options.length && (session.activeQid === editingQid || session.results?.[editingQid])) {
      if (!confirm('選択肢の数が変わります。すでに集まった票と食い違うため、保存後に「票をリセット」を行ってください。続けますか？')) return;
    }
    const qid = editingQid || 'q' + randomId(8);
    const order = existing ? existing.order : Date.now();
    setEditing(null); // 先にフォームを空にする（保存完了を待つと、続けて入力した内容を消してしまう）
    await setDoc(answersRef, { [qid]: correct }, { merge: true });
    await updateDoc(sessionRef, {
      [`questions.${qid}`]: { text, options, order, multi, exclusive },
      [`revealed.${qid}`]: deleteField(), // 編集したら正解表示は取り消す
    });
  }
}
