/**
 * photo-upload.js — 写真（frame）の非公開リポジトリへのアップロード。
 *
 * 設計：howl-agent/docs/photo-attachment-design-2026-11-29.md の Phase 1-4 と §9 の決定。
 * - 保存先は写真専用の非公開リポジトリ Joe-wolf-woof/howlink-photos。
 *   エピソード同期（howlink.ar）とは別の第2トークンを使う（キーは下記定数）。
 * - 送るのは frame（カメラのみ・最大辺1024px）の base64 そのもの。
 *   ファイル名は photos/<photo_id>.jpg で一意にする。
 * - サイズガード：900KB を超える画像は送らず、スキップとして記録する
 *   （GitHub Contents API の1MB上限対策。設計書では再エンコードも選択肢だが、
 *   JOE 決定「frame はそのまま」に従い、再エンコードせずスキップする）。
 * - 冪等性：送信済み photo_id（呼び出し側が localStorage で保持する集合）を
 *   再送しない。リモートに既に存在する場合も送信済みとして扱う。
 * - PHOTO_UPLOAD_ENABLED（photo-link.js）が false の間は、fetch を一切呼ばない。
 *   有効化は後段の判断であり、このモジュールの既定でも無効。
 * このモジュールは DOM・IndexedDB・localStorage に直接触れず、必要なデータと
 * コールバックを引数で受け取る（単体テストで fetch をモックできるようにするため）。
 */
import { PHOTO_UPLOAD_ENABLED, isPhotoId } from './photo-link.js';

/** 写真リポジトリの Contents API（photos ディレクトリ） */
export const PHOTO_REPO_API = 'https://api.github.com/repos/Joe-wolf-woof/howlink-photos/contents/photos';
/** 写真用 PAT の localStorage キー（同期用 howling_github_token とは分ける） */
export const PHOTO_TOKEN_KEY = 'howling_github_photos_token';
/** 送信済み photo_id 集合の localStorage キー */
export const UPLOADED_PHOTOS_KEY = 'howling_uploaded_photo_ids';
/** スキップ記録の localStorage キー */
export const PHOTO_SKIP_LOG_KEY = 'howling_photo_upload_skips';
/** アップロード上限（バイト）。Contents API の1MB上限に対する安全側の値 */
export const PHOTO_UPLOAD_MAX_BYTES = 900 * 1024;

/** リポジトリ内のファイルパス（photo_id ベースで一意） */
export function photoFilePath(photoId) {
  return `photos/${photoId}.jpg`;
}

/** Contents API の対象 URL */
export function photoContentUrl(photoId) {
  return `${PHOTO_REPO_API}/${photoId}.jpg`;
}

/** base64 文字列のデコード後バイト数（パディング分を差し引く） */
export function base64ByteSize(b64) {
  const s = String(b64 || '').replace(/\s/g, '');
  if (!s) return 0;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - pad);
}

/** frame（{mimeType, data(base64)}）のバイト数。不正な形なら0 */
export function frameByteSize(frame) {
  return frame && typeof frame.data === 'string' ? base64ByteSize(frame.data) : 0;
}

/**
 * アップロード候補を選ぶ。
 * 「見せた」エピソードが photo_id を持ち、その写真レコード（frame 付き）が
 * 端末にあり、まだ送信済みでないものだけを、重複なくエピソード順に返す。
 * 写真レコードが無い photo_id（他端末由来など）は候補にしない。
 */
export function selectPhotosToUpload(episodes, photos, uploadedIds) {
  const byId = new Map();
  for (const p of Array.isArray(photos) ? photos : []) {
    if (p && isPhotoId(p.photo_id) && !byId.has(p.photo_id)) byId.set(p.photo_id, p);
  }
  const seen = new Set();
  const out = [];
  for (const ep of Array.isArray(episodes) ? episodes : []) {
    const id = ep && ep.photo;
    if (!isPhotoId(id) || seen.has(id)) continue;
    seen.add(id);
    if (uploadedIds && uploadedIds.has(id)) continue;
    const photo = byId.get(id);
    if (!photo || !photo.frame || typeof photo.frame.data !== 'string' || !photo.frame.data) continue;
    out.push({ photoId: id, frame: photo.frame });
  }
  return out;
}

/** Contents API の PUT ボディ */
export function buildPhotoPutBody(photoId, frame) {
  return {
    message: `Add photo ${photoId} from HowLink app`,
    content: frame.data,
  };
}

/**
 * 写真を非公開リポジトリへ同期する。
 * 引数：
 * - enabled: 既定は PHOTO_UPLOAD_ENABLED。false の間は fetch を一切呼ばない。
 * - token: 写真用 PAT（第2トークン）。無い場合は何もしない。
 * - episodes / photos: ローカルエピソードと IndexedDB の写真レコード。
 * - uploadedIds: 送信済み photo_id の Set。
 * - onUploaded(photoId): 送信済み（既存を含む）になったときに呼ばれる。
 * - onSkip({photoId, reason, bytes}): サイズ超過で送らなかったときに呼ばれる。
 * - fetchImpl: テスト用の差し替え口（既定は global fetch）。
 * 1枚の失敗で全体は止めず、結果オブジェクトに内訳を返す。
 */
export async function syncPhotos({
  enabled = PHOTO_UPLOAD_ENABLED,
  token = '',
  episodes = [],
  photos = [],
  uploadedIds = new Set(),
  onUploaded = () => {},
  onSkip = () => {},
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  const result = { status: 'done', uploaded: [], already: [], skipped: [], failed: [] };
  if (!enabled) {
    result.status = 'disabled';
    return result;
  }
  if (!token) {
    result.status = 'no-token';
    return result;
  }
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
  };
  for (const { photoId, frame } of selectPhotosToUpload(episodes, photos, uploadedIds)) {
    const bytes = frameByteSize(frame);
    if (bytes > PHOTO_UPLOAD_MAX_BYTES) {
      const skip = { photoId, reason: 'too-large', bytes };
      result.skipped.push(skip);
      try { onSkip(skip); } catch { /* 記録の失敗で同期は止めない */ }
      continue;
    }
    const url = photoContentUrl(photoId);
    try {
      // 冪等性：リモートに既にあれば送らず、送信済みとして扱う。
      const getRes = await fetchImpl(url, { headers });
      if (getRes.ok) {
        result.already.push(photoId);
        try { onUploaded(photoId); } catch { /* 同上 */ }
        continue;
      }
      if (getRes.status !== 404) throw new Error(`GitHub GET ${getRes.status}`);
      const putRes = await fetchImpl(url, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPhotoPutBody(photoId, frame)),
      });
      if (!putRes.ok) throw new Error(`GitHub PUT ${putRes.status}`);
      result.uploaded.push(photoId);
      try { onUploaded(photoId); } catch { /* 同上 */ }
    } catch (err) {
      result.failed.push({ photoId, error: String((err && err.message) || err) });
    }
  }
  return result;
}
