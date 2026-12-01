// 参加者用 QR の印刷ページ（管理画面の「参加者用 QR を印刷」から開く）
// このページは管理キーを受け取らない。刷られるのは参加者用のアドレスの QR だけ。
import { init, params, $, el, joinUrl, renderQr, doc, getDoc } from './common.js';

const sid = (params.get('s') || '').trim().toUpperCase();
const bar = $('#bar');
const fail = (text) => bar.replaceChildren(el('p', { class: 'err', text }));

if (!sid) {
  fail('セッションが指定されていません。管理画面の「参加者用 QR を印刷」から開いてください。');
} else {
  try {
    const { db } = await init({ fatal: false });
    const snap = await getDoc(doc(db, 'sessions', sid));
    if (!snap.exists()) {
      fail(`セッション ${sid} が見つかりません。削除されたか、コードが違います。`);
    } else {
      const title = snap.data().title || '';
      $('#p-kicker').textContent = title;
      renderQr($('#p-qr'), joinUrl(sid));
      $('#sheet').hidden = false;
      document.title = `参加者用 QR（${title}）`;
      bar.replaceChildren(
        el('p', {}, 'このセッションの参加者用 QR です: ', el('b', { text: `${title}（コード ${sid}）` })),
        el('button', { type: 'button', text: '印刷する', onclick: () => window.print() }),
        el('p', { class: 'warn', text: '本番用のセッションで印刷してください。セッションを作り直すと QR が変わり、刷った紙は使えなくなります。' }),
        el('p', { text: '用紙は A4 縦、倍率 100%、余白「なし」または「既定」で 1 枚に収まります。日付やアドレスが紙に入る場合は、印刷画面の「ヘッダーとフッター」のチェックを外してください。紙のいちばん上の行は、セッション名がそのまま入ります。' }));
    }
  } catch (err) {
    fail('サーバーに接続できませんでした。通信環境を確認して再読み込みしてください。（' + (err.code || err.message) + '）');
  }
}
