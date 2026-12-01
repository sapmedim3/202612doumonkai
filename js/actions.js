// 進行操作（管理画面と、クリッカー操作つき投影画面の両方から使う）
import {
  tally, sortedQuestions,
  doc, collection, query, where, getDoc, getDocs, setDoc, updateDoc, deleteField,
} from './common.js';

/** この端末を管理者として登録する。管理キーが正しいときだけルールが許可する。 */
export async function claimAdmin(db, sid, uid, key) {
  try {
    const ref = doc(db, 'sessions', sid, 'admins', uid);
    if ((await getDoc(ref)).exists()) return true;
    if (!key) return false;
    await setDoc(ref, { key });
    return true;
  } catch {
    return false;
  }
}

/**
 * getSession(): 最新のセッションデータ / getAnswers(): 正解データ {qid: [選択肢番号]}
 */
export function makeActions(db, sid, getSession, getAnswers) {
  const sessionRef = doc(db, 'sessions', sid);
  const votesCol = collection(db, 'sessions', sid, 'votes');
  const correctOf = (qid) => getAnswers()?.[qid] || [];

  async function closeQuestion(qid) {
    // 先に締め切ってから集計する（締切後の票はルールで拒否されるので取りこぼしがない）
    await updateDoc(sessionRef, { phase: 'closed' });
    const q = getSession().questions[qid];
    const snap = await getDocs(query(votesCol, where('qid', '==', qid)));
    await updateDoc(sessionRef, { [`results.${qid}`]: tally(snap, q.options.length) });
  }

  async function openQuestion(qid) {
    const s = getSession();
    if (s.phase === 'open' && s.activeQid && s.activeQid !== qid) await closeQuestion(s.activeQid);
    // 再開時は正解表示を取り消す（正解が見えたまま投票できてしまうのを防ぐ）
    await updateDoc(sessionRef, { activeQid: qid, phase: 'open', [`revealed.${qid}`]: deleteField() });
  }

  async function revealAnswer(qid) {
    const correct = correctOf(qid);
    if (!correct.length) return;
    const s = getSession();
    if (s.activeQid === qid && s.phase === 'open') await closeQuestion(qid);
    await updateDoc(sessionRef, { [`revealed.${qid}`]: correct });
  }

  async function goIdle() {
    const s = getSession();
    if (s.phase === 'open' && s.activeQid) await closeQuestion(s.activeQid);
    await updateDoc(sessionRef, { activeQid: null, phase: 'idle' });
  }

  /** クリッカー用: 受付開始 → 締切 → （正解表示）→ 次の質問 … → 待機画面 */
  async function advance() {
    const s = getSession();
    const questions = sortedQuestions(s);
    const index = questions.findIndex((q) => q.id === s.activeQid);
    if (index < 0) {
      if (questions[0]) await openQuestion(questions[0].id);
    } else if (s.phase === 'open') {
      await closeQuestion(s.activeQid);
    } else if (correctOf(s.activeQid).length && !s.revealed?.[s.activeQid]) {
      await revealAnswer(s.activeQid);
    } else if (questions[index + 1]) {
      await openQuestion(questions[index + 1].id);
    } else {
      await goIdle();
    }
  }

  /** advance() が次に何をするかの短い説明 */
  function nextLabel() {
    const s = getSession();
    const questions = sortedQuestions(s);
    const index = questions.findIndex((q) => q.id === s.activeQid);
    if (index < 0) return questions[0] ? '受付開始' : '';
    if (s.phase === 'open') return '締め切る';
    if (correctOf(s.activeQid).length && !s.revealed?.[s.activeQid]) return '正解を表示';
    return questions[index + 1] ? '次の質問へ' : '終了（待機画面へ）';
  }

  return { closeQuestion, openQuestion, revealAnswer, goIdle, advance, nextLabel };
}
