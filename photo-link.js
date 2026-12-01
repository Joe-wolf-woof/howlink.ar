/**
 * photo-link.js — 写真とエピソードの紐付け（photo_id）と、見せた記憶の同期フォーマット。
 *
 * 設計：howl-agent/docs/photo-attachment-design-2026-11-29.md の Phase 1（1〜3）。
 * - 写真レコードとエピソードは共通の photo_id（不透明な参照文字列）で結び付ける。
 * - 同期フォーマットは {date, kind, text, photo?}。photo は任意フィールドで、
 *   無い旧データは従来どおり読み込める（後方互換）。
 * - 写真バイト列のアップロードは PHOTO_UPLOAD_ENABLED で制御する
 *   （2026-12-01 に有効化）。有効時は photo-upload.js 経由でのみ、
 *   オーナー端末から非公開リポジトリ（howlink-photos）へ送信される。
 * このモジュールは DOM・通信に依存しない純粋関数のみで構成し、単体テスト可能にする。
 */

export const PHOTO_UPLOAD_ENABLED = true;

/** 写真の一意な ID を採番する（例：ph_<時刻base36><乱数base36>）。 */
export function generatePhotoId() {
  return `ph_${Date.now().toString(36)}${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}

/** 有効な photo_id 形式かどうか。同期に乗せてよい参照はこの形式だけに限る。 */
export function isPhotoId(v) {
  return typeof v === 'string' && /^ph_[0-9a-z]+$/.test(v);
}

/**
 * ローカルエピソードのレコードを作る。
 * photoId が有効な場合のみ photo フィールドを含める（旧レコードと同形を保つ）。
 */
export function buildShownEpisode({ id, date, text, userText, photoId }) {
  const ep = { id, date, kind: 'shown', text, userText: userText || '' };
  if (isPhotoId(photoId)) ep.photo = photoId;
  return ep;
}

/**
 * 同期フォーマットへの正規化。
 * {date, kind:'shown', text} に落とし、photo は有効な photo_id のときだけ保持する。
 * photo 以外の余分なフィールド（画像データ等）はここで必ず落ちる。
 */
export function normalizeShownList(list) {
  return (Array.isArray(list) ? list : [])
    .filter((i) => i && i.date && i.text)
    .map((i) => {
      const item = { date: i.date, kind: 'shown', text: i.text };
      if (isPhotoId(i.photo)) item.photo = i.photo;
      return item;
    })
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

/**
 * リモートとローカルの見せた記憶をマージする。
 * 重複判定キーは従来どおり「日付(10文字)|text」。
 * 重複した項目で片方だけが photo を持つ場合は、参照を失わないよう引き継ぐ。
 */
export function mergeShownLists(remote, local) {
  const seen = new Map();
  const merged = [];
  for (const item of normalizeShownList([...(remote || []), ...(local || [])])) {
    const key = `${String(item.date).slice(0, 10)}|${item.text}`;
    const existing = seen.get(key);
    if (existing) {
      if (!existing.photo && item.photo) existing.photo = item.photo;
      continue;
    }
    seen.set(key, item);
    merged.push(item);
  }
  return merged;
}
