/**
 * 差分同期の判定ロジック（純粋関数）
 *
 * Issue #2 Stage 2。ネットワークもファイルシステムも触らないので、
 * 「どういう状態のときに何をするか」だけをテストで固定できる。
 *
 * 判定の骨子:
 *   取得元が変わったか × ローカルが編集されたか の 2 軸
 *
 *                     ローカル未編集     ローカル編集済み
 *   取得元 未変更      unchanged          local_modified（上書きしない）
 *   取得元 更新        update             conflict（自動上書きしない）
 *
 * 判断材料が足りないときは「書かない」側に倒す（unknown_local / adopt）。
 */

/** 取りうる行動 */
export const SYNC_ACTIONS = [
  'create', // ローカルに無いので新規作成
  'update', // 取得元が更新され、ローカルは未編集
  'unchanged', // 取得元もローカルも変化なし
  'local_modified', // ローカルだけ編集されている（取得元は未変更）
  'conflict', // 取得元更新 かつ ローカル編集
  'conflict_overwritten', // conflict を --force で上書きした
  'adopt', // 既存ファイルだが記録が無い。記録だけ作る
  'unknown_local', // ローカル編集の有無を判断できない
  'missing', // 取得元に見つからない
  'orphan', // 取得元でカテゴリが変わり、旧パスのファイルが取り残された
  'error', // 取得・保存に失敗
];

/** サマリ上の区分（受入条件が要求する 6 区分） */
const ACTION_BUCKET = {
  create: 'added',
  update: 'updated',
  conflict_overwritten: 'updated',
  unchanged: 'skipped',
  local_modified: 'skipped',
  adopt: 'skipped',
  unknown_local: 'skipped',
  conflict: 'conflict',
  missing: 'missing',
  // 旧パスの取り残しも「その場所には取得元の文書が無い」ため missing に数える
  orphan: 'missing',
  error: 'error',
};

/**
 * 1 文書について何をするかを決める。
 *
 * @param {Object} input
 *   remote  {contentHash, updatedAt}  取得元の現在の状態
 *   record  DB の行（null なら未記録）
 *   local   {exists, bodyHash}        ローカルファイルの現在の状態
 *   force   true なら conflict でも上書きする
 * @returns {{action: string, write: boolean, reason: string,
 *            remoteChanged: boolean, localModified: (boolean|null)}}
 */
export function decideSyncAction({ remote, record, local, force = false }) {
  // --- ローカルに無い ---
  if (!local || !local.exists) {
    return result('create', true, 'ローカルにファイルがありません');
  }

  // --- 記録が無い（backfill 前 / 手で置かれたファイル）---
  if (!record) {
    return result(
      'adopt',
      false,
      'sync-state に記録がないため、ローカル編集の有無を判断できません。記録のみ作成し上書きしません'
    );
  }

  // --- 取得元が変わったか ---
  const remoteChanged = isRemoteChanged(remote, record);

  // --- ローカルが編集されたか ---
  if (!record.local_content_hash) {
    return result(
      'unknown_local',
      false,
      'local_content_hash が未記録のためローカル編集の有無を判断できません',
      { remoteChanged, localModified: null }
    );
  }
  const localModified = local.bodyHash !== record.local_content_hash;

  if (remoteChanged && localModified) {
    if (force) {
      return result('conflict_overwritten', true, '--force 指定のため取得元の内容で上書きしました', {
        remoteChanged,
        localModified,
      });
    }
    return result(
      'conflict',
      false,
      '取得元が更新され、かつローカルも編集されています。自動上書きしません',
      { remoteChanged, localModified }
    );
  }

  if (remoteChanged) {
    return result('update', true, '取得元が更新されています', { remoteChanged, localModified });
  }

  if (localModified) {
    return result('local_modified', false, 'ローカルのみ編集されています。上書きしません', {
      remoteChanged,
      localModified,
    });
  }

  return result('unchanged', false, '取得元・ローカルとも変化なし', { remoteChanged, localModified });
}

/**
 * 取得元が変わったかを判定する。
 * 本文ハッシュがあればそれを優先し（updated_at だけ動く更新を無視できる）、
 * 無ければ updated_at で判定する。
 */
function isRemoteChanged(remote, record) {
  if (remote?.contentHash && record.source_content_hash) {
    return remote.contentHash !== record.source_content_hash;
  }
  if (remote?.updatedAt && record.source_updated_at) {
    const current = Date.parse(remote.updatedAt);
    const recorded = Date.parse(record.source_updated_at);
    if (Number.isNaN(current) || Number.isNaN(recorded)) return true;
    return current > recorded;
  }
  // 比較材料が無い場合は「変わった」とみなす（取りこぼしより再取得を選ぶ）
  return true;
}

function result(action, write, reason, extra = {}) {
  return { action, write, reason, remoteChanged: null, localModified: null, ...extra };
}

/**
 * 取得元からの欠落を確定してよいかを判定する。
 *
 * Issue #2 設計原則5「削除誤判定の防止」の実装。
 * 次の 3 条件すべてを満たしたときだけ sync_status: source_missing にする。
 *   1. 全件同期が正常終了している（API失敗・ページネーション漏れの最中に判定しない）
 *   2. 連続不在回数が閾値以上（カテゴリ移動・WIP変化の一時的な不在を除外）
 *   3. 記事ID個別取得でも取得できない（一覧に出ないだけの権限変更等を除外）
 *
 * 業務状態 status（deprecated 等）の変更は常に人間判断なので、ここでは行わない。
 */
export function decideMissingCandidate({
  fullSyncSucceeded,
  missingCount,
  individualFetchFailed,
  threshold = 3,
}) {
  if (!fullSyncSucceeded) {
    return {
      sourceMissing: false,
      changeStatus: false,
      reason: '全件同期が正常終了していないため欠落と判定しません（API失敗・ページネーション漏れの可能性）',
    };
  }
  if (!individualFetchFailed) {
    return {
      sourceMissing: false,
      changeStatus: false,
      reason: '記事ID個別取得では取得できたため欠落ではありません（一覧に出ないだけ）',
    };
  }
  if (missingCount < threshold) {
    return {
      sourceMissing: false,
      changeStatus: false,
      reason: `連続不在 ${missingCount} 回で閾値 ${threshold} に達していません（カテゴリ移動・WIP変化の可能性）`,
    };
  }
  return {
    sourceMissing: true,
    changeStatus: false, // status の変更は人間判断
    reason: `全件同期成功 + 連続不在 ${missingCount} 回 + 個別取得も失敗`,
  };
}

/** 同期サマリの器を作る */
export function newSyncSummary(source) {
  return {
    source,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    fullSyncSucceeded: null,
    totals: { added: 0, updated: 0, skipped: 0, conflict: 0, missing: 0, error: 0 },
    actionCounts: {},
    items: [],
  };
}

/** 判定結果をサマリへ足す */
export function recordSyncResult(summary, item) {
  const bucket = ACTION_BUCKET[item.action];
  if (!bucket) {
    throw new Error(`未知の同期アクションです: ${item.action}`);
  }
  summary.totals[bucket]++;
  summary.actionCounts[item.action] = (summary.actionCounts[item.action] || 0) + 1;
  summary.items.push(item);
  return summary;
}
