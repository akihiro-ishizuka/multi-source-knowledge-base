/**
 * ダウンローダから sync-state DB へ記録するための補助。
 *
 * 方針:
 *   - DB への記録は「あると嬉しい付随情報」であり、ダウンロード自体を失敗させない。
 *     書き込みに失敗しても警告を出して続行する。
 *   - プロセス内で DB を 1 度だけ開き、終了時に閉じる
 *     （download-article.js はカテゴリ 1 件で数百ファイルを保存するため）。
 */

import path from 'path';
import { fileURLToPath } from 'url';

import { openSyncState, DEFAULT_DB_PATH } from './sync-state.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let cached; // { db } | { failed: true }

/** 既定の DB パス。KB_SYNC_STATE_PATH で差し替えられる（動作確認・テスト用） */
export function defaultDbPath() {
  return process.env.KB_SYNC_STATE_PATH || path.join(ROOT, DEFAULT_DB_PATH);
}

/**
 * プロセス内で共有する sync-state DB を返す。開けなければ null（呼び出し側は続行する）。
 */
export function getSyncState(dbPath = defaultDbPath()) {
  if (cached?.failed) return null;
  if (cached?.db) return cached.db;

  try {
    const db = openSyncState(dbPath);
    cached = { db };
    const close = () => {
      try {
        db.close();
      } catch {
        /* 既に閉じている */
      }
    };
    process.once('exit', close);
    return db;
  } catch (error) {
    cached = { failed: true };
    console.error(`⚠️  sync-state DB を開けませんでした（記録をスキップします）: ${error.message}`);
    return null;
  }
}

/**
 * 保存したファイルの絶対パスを docs/ からの相対 POSIX パスに変換する。
 * docs/ の外にある場合は null を返す（DB の主キーは docs/ 相対で統一するため）。
 */
export function docsRelativePath(absoluteFilePath, docsDir = path.join(ROOT, 'docs')) {
  const relative = path.relative(docsDir, absoluteFilePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative.replace(/\\/g, '/');
}

/**
 * docs/ 相対パスの記録を取得する。DB が開けなければ null（＝記録なし扱い）。
 * 差分同期はここが null のとき「判断できない」側に倒す。
 */
export function getRecord(relativePath) {
  const db = getSyncState();
  if (!db) return null;
  try {
    return db.getDocument(relativePath) || null;
  } catch (error) {
    console.error(`⚠️  sync-state の読み取りに失敗しました (${relativePath}): ${error.message}`);
    return null;
  }
}

/**
 * ダウンロード結果を DB に記録する（失敗しても例外を投げない）。
 * @param {Object} record  sync-state.upsertDocument が受け取る形。path は docs/ 相対
 */
export function recordDocument(record) {
  if (!record?.path) return false;
  const db = getSyncState();
  if (!db) return false;
  try {
    db.upsertDocument(record);
    return true;
  } catch (error) {
    console.error(`⚠️  sync-state への記録に失敗しました (${record.path}): ${error.message}`);
    return false;
  }
}
