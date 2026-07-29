/**
 * 文書メタデータのスキーマ定義と由来推定
 *
 * Issue #2 設計原則2「frontmatterには人間が読む意味のある属性のみ」に従い、
 * ここで定義するのは frontmatter に書く業務的な属性だけ。
 * 機械管理情報（ハッシュ・ETag・indexed_at 等）は sync-state.js の DB 側に持つ。
 *
 * 設計原則1「業務状態と同期状態を分離する」:
 *   status      … 業務状態（人間が決める。同期処理は変更しない）
 *   sync_status … 同期状態（同期処理が決める。DB 側にのみ持つ）
 */

/** 文書の由来 */
export const SOURCES = ['esa', 'web', 'git', 'manual'];

/** 誰がこのファイルを管理するか（human 以外は自動同期に上書きされうる） */
export const MANAGED_BY = ['esa-sync', 'web-sync', 'git-sync', 'human'];

/** 文書の種類 */
export const DOCUMENT_TYPES = ['meeting', 'specification', 'knowledge', 'memo', 'reference'];

/** 業務状態 */
export const STATUSES = ['active', 'deprecated', 'archived'];

/** 同期状態（DB 側のみ。frontmatter には書かない） */
export const SYNC_STATUSES = ['synced', 'modified_local', 'conflict', 'source_missing', 'error'];

/** source → managed_by の正しい対応 */
export const MANAGED_BY_FOR_SOURCE = {
  esa: 'esa-sync',
  web: 'web-sync',
  git: 'git-sync',
  manual: 'human',
};

/**
 * frontmatter のキー順。既存の download-article.js / download-web.js が出す順を前段に置き、
 * Stage 1 で追加する 4 キーを末尾に固定する（既存ファイルの差分を末尾追記だけに留めるため）。
 */
export const FRONTMATTER_KEY_ORDER = [
  'title',
  'date',
  'updated_at',
  'author',
  'updated_by',
  'category',
  'tags',
  'post_number',
  'url',
  'source',
  'managed_by',
  'document_type',
  'status',
];

/** backfill がファイルへ書き込むキー（これ以外は触らない） */
export const BACKFILL_KEYS = ['source', 'managed_by', 'document_type', 'status'];

/**
 * 参照コーパス（実務資料と分離する大規模コーパス）。
 * Issue #2 設計原則7 に従い、Markdown は書き換えず DB 側でメタデータを補完する。
 */
export const REFERENCE_CORPUS_PREFIXES = [
  'knowledge/B32doc',
  'knowledge/catiadoc',
  'knowledge/generated',
];

export function toPosixPath(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

/** download-batch.js の generateFolderName と同一ロジック */
function safeBatchName(name) {
  return String(name)
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function withDocsPrefix(dir) {
  const normalized = toPosixPath(dir).replace(/\/$/, '');
  return normalized === 'docs' || normalized.startsWith('docs/') ? normalized : `docs/${normalized}`;
}

/**
 * batch-config.js の各バッチが書き込む出力先ディレクトリ（"docs/xxx"）を解決する。
 * download-batch.js / download-git.js の出力先解決と同じ規則に合わせている。
 * @returns {Array<{name: string, type: 'esa'|'web'|'git', dir: string}>}
 */
export function resolveBatchOutputDirs(batchConfigs = {}) {
  const results = [];
  for (const [name, cfg] of Object.entries(batchConfigs)) {
    if (Array.isArray(cfg)) {
      results.push({ name, type: 'esa', dir: `docs/${safeBatchName(name)}` });
    } else if (cfg && typeof cfg === 'object' && cfg.type === 'web') {
      results.push({ name, type: 'web', dir: withDocsPrefix(cfg.outputDir || safeBatchName(name)) });
    } else if (cfg && typeof cfg === 'object' && cfg.type === 'git') {
      results.push({
        name,
        type: 'git',
        dir: cfg.outputDir ? withDocsPrefix(cfg.outputDir) : `docs/${extractRepoName(cfg.repository || '')}`,
      });
    }
  }
  return results;
}

/**
 * git バッチの出力先ディレクトリ一覧（"docs/xxx"）。
 * この配下のファイルは git クローンで置き換わるため Markdown を書き換えない。
 */
export function resolveGitOutputDirs(batchConfigs = {}) {
  return [...new Set(resolveBatchOutputDirs(batchConfigs).filter((b) => b.type === 'git').map((b) => b.dir))];
}

function extractRepoName(repository) {
  const cleaned = toPosixPath(repository).replace(/\.git$/, '').replace(/\/$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  const last = parts[parts.length - 1] || 'repository';
  // SSH 形式（git@github.com:user/repo）の user:repo 部分を落とす
  return last.includes(':') ? last.split(':').pop() : last;
}

/** docs/ からの相対パスが参照コーパスかどうか */
export function isReferenceCorpus(relativePath) {
  const p = toPosixPath(relativePath);
  return REFERENCE_CORPUS_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + '/'));
}

function hasPostNumber(frontmatter) {
  const v = frontmatter?.post_number;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0;
  // 文字列で来た場合も数値だけなら esa とみなす（"#398 の話" のような本文断片は除外）
  if (typeof v === 'string') return /^\d+$/.test(v.trim()) && Number(v) > 0;
  return false;
}

function inferDocumentType(posixPath, frontmatter) {
  if (isReferenceCorpus(posixPath)) return { value: 'reference', reason: '参照コーパス配下' };

  const path = posixPath;
  if (/(^|\/)(要件|仕様|仕様書|requirements?|spec)(\/|$)/i.test(path)) {
    return { value: 'specification', reason: 'パスに要件/仕様を含む' };
  }
  if (/(議事録|定例|meeting|ミーティング|打合せ|打ち合わせ|キックオフ)/.test(path)) {
    return { value: 'meeting', reason: 'パスに議事録/定例を含む' };
  }
  if (/(^|\/)(メモ|memo|notes?)(\/|$)/i.test(path)) {
    return { value: 'memo', reason: 'パスにメモを含む' };
  }
  if (/メモ/.test(path)) return { value: 'memo', reason: 'パスにメモを含む' };
  if (frontmatter?.category && /(議事録|定例)/.test(String(frontmatter.category))) {
    return { value: 'meeting', reason: 'category に議事録/定例を含む' };
  }
  return { value: 'knowledge', reason: '既定値' };
}

/**
 * 文書の由来・種類・業務状態を推定する。
 *
 * 既に frontmatter に値がある場合は常にそれを優先する（人間が書いた値を機械が上書きしない）。
 * 推定の根拠は reasons に必ず残し、dry-run で人間が検証できるようにする。
 *
 * @param {{relativePath: string, frontmatter: Object, gitOutputDirs?: string[]}} input
 *   relativePath  docs/ からの相対パス
 *   gitOutputDirs batch-config.js の git バッチ出力先（"docs/xxx" 形式）
 * @returns {{source, managed_by, document_type, status, reasons: string[], conflict: boolean}}
 */
export function classifyDocument({ relativePath, frontmatter = {}, gitOutputDirs = [] }) {
  const posixPath = toPosixPath(relativePath);
  const reasons = [];
  let conflict = false;

  // --- source ---
  const declaredSource = typeof frontmatter.source === 'string' ? frontmatter.source.trim().toLowerCase() : '';
  const gitPrefixes = gitOutputDirs
    .map((d) => toPosixPath(d).replace(/^docs\//, '').replace(/\/$/, ''))
    .filter(Boolean);
  const inGitDir = gitPrefixes.some((prefix) => posixPath === prefix || posixPath.startsWith(prefix + '/'));

  let inferredSource;
  if (hasPostNumber(frontmatter)) {
    inferredSource = 'esa';
    reasons.push(`post_number=${frontmatter.post_number} → esa`);
  } else if (declaredSource === 'web') {
    inferredSource = 'web';
    reasons.push('frontmatter の source: web → web');
  } else if (inGitDir) {
    inferredSource = 'git';
    reasons.push('git バッチ出力先配下 → git');
  } else {
    inferredSource = 'manual';
    reasons.push('esa/web/git のいずれの条件にも該当せず → manual');
  }

  let source = inferredSource;
  if (declaredSource && SOURCES.includes(declaredSource) && declaredSource !== inferredSource) {
    // 人間が書いた値を優先しつつ、食い違いは必ず報告する
    source = declaredSource;
    conflict = true;
    reasons.push(`既存の source: ${declaredSource} を優先（推定は ${inferredSource}）`);
  }

  // --- managed_by ---
  const declaredManagedBy =
    typeof frontmatter.managed_by === 'string' ? frontmatter.managed_by.trim() : '';
  let managed_by = MANAGED_BY_FOR_SOURCE[source];
  if (declaredManagedBy && MANAGED_BY.includes(declaredManagedBy)) {
    if (declaredManagedBy !== managed_by) {
      conflict = true;
      reasons.push(`既存の managed_by: ${declaredManagedBy} を優先（推定は ${managed_by}）`);
    }
    managed_by = declaredManagedBy;
  }

  // --- document_type ---
  const declaredType = typeof frontmatter.document_type === 'string' ? frontmatter.document_type.trim() : '';
  let document_type;
  if (declaredType && DOCUMENT_TYPES.includes(declaredType)) {
    document_type = declaredType;
    reasons.push(`既存の document_type: ${declaredType} を維持`);
  } else {
    const inferred = inferDocumentType(posixPath, frontmatter);
    document_type = inferred.value;
    reasons.push(`document_type=${inferred.value}（${inferred.reason}）`);
  }

  // --- status ---
  const declaredStatus = typeof frontmatter.status === 'string' ? frontmatter.status.trim() : '';
  let status;
  if (declaredStatus && STATUSES.includes(declaredStatus)) {
    status = declaredStatus;
    reasons.push(`既存の status: ${declaredStatus} を維持`);
  } else if (/(^|\/)Archived(\/|$)/i.test(posixPath)) {
    status = 'archived';
    reasons.push('パスに Archived を含む → archived');
  } else {
    status = 'active';
    reasons.push('status=active（既定値）');
  }

  return { source, managed_by, document_type, status, reasons, conflict };
}

/**
 * メタデータの列挙値と整合性を検証する。
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateMetadata(meta = {}) {
  const errors = [];
  const check = (key, allowed) => {
    const v = meta[key];
    if (v === undefined || v === null || v === '') return;
    if (!allowed.includes(v)) {
      errors.push(`${key}: "${v}" は不正（許可値: ${allowed.join(' | ')}）`);
    }
  };

  check('source', SOURCES);
  check('managed_by', MANAGED_BY);
  check('document_type', DOCUMENT_TYPES);
  check('status', STATUSES);
  check('sync_status', SYNC_STATUSES);

  if (
    meta.source &&
    meta.managed_by &&
    SOURCES.includes(meta.source) &&
    MANAGED_BY.includes(meta.managed_by) &&
    MANAGED_BY_FOR_SOURCE[meta.source] !== meta.managed_by
  ) {
    errors.push(
      `managed_by: source=${meta.source} には ${MANAGED_BY_FOR_SOURCE[meta.source]} が対応（指定は ${meta.managed_by}）`
    );
  }

  return { ok: errors.length === 0, errors };
}
