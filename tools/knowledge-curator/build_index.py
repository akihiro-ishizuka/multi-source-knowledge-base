#!/usr/bin/env python3
"""B32doc（CATIA V5 公式ヘルプ・約8万MD）から軽量な索引を生成する。

``docs/knowledge/B32doc/md_out/online/Japanese/<MODULE>_C2/`` 以下の MD を走査し、
ノイズ（icons_C2 / 画像OCR / サンプル / 目次 等）を除外して、索引化に値する
ページだけを ``procedures-index.jsonl`` に登録する。あわせてモジュール一覧
``modules.json`` とビルド統計 ``build-report.json`` を出力する。

使い方（Windows・単一行）:
    python tools/knowledge-curator/build_index.py \
        --source docs/knowledge/B32doc/md_out/online/Japanese \
        --output docs/knowledge/generated/b32doc

出力はすべて ``docs/`` 配下（gitignore 対象・再生成可能）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import filters
import module_dictionary

# tools/knowledge-curator/build_index.py → parents[2] がリポジトリルート
ROOT = Path(__file__).resolve().parents[2]

DEFAULT_SOURCE = ROOT / "docs" / "knowledge" / "B32doc" / "md_out" / "online" / "Japanese"
DEFAULT_OUTPUT = ROOT / "docs" / "knowledge" / "generated" / "b32doc"
CONTROL_DIR = ROOT / "docs" / "knowledge" / "B32doc" / "md_out" / "control"

SECTION_HEADERS = ("## Summary Keys", "## Extracted Content", "## Structured Data", "## Links")
MAX_HEADINGS = 40
MAX_SUMMARY_CHARS = 300
MAX_LINKS = 30


# --------------------------------------------------------------------------- #
# パーサ群（PyYAML 不使用 / stdlib のみ）
# --------------------------------------------------------------------------- #
def _unquote(val: str) -> str:
    """前後のシングル/ダブルクォートを剥がす。"""
    val = val.strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
        return val[1:-1]
    return val


def parse_front_matter(text: str) -> tuple[dict, str]:
    """先頭の ``---`` ブロックを平坦な dict として取り出し、本文を返す。

    フィールドはスカラー ``key: value`` とリスト（``tags`` / ``errors``）のみ。
    ``key: []`` は空リスト、``key:``（値なし）に続く ``- item`` 行もリストとして扱う。
    """
    if not text.startswith("---"):
        return {}, text
    lines = text.split("\n")
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        return {}, text

    meta: dict = {}
    cur_key: str | None = None
    list_re = re.compile(r"^\s*-\s+(.*)$")
    kv_re = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$")
    for line in lines[1:end]:
        if not line.strip():
            continue
        m = list_re.match(line)
        if m and cur_key is not None and isinstance(meta.get(cur_key), list):
            meta[cur_key].append(_unquote(m.group(1)))
            continue
        m = kv_re.match(line)
        if not m:
            continue
        key, val = m.group(1), m.group(2).strip()
        if val == "" or val == "[]":
            meta[key] = []
            cur_key = key
        else:
            meta[key] = _unquote(val)
            cur_key = key

    body = "\n".join(lines[end + 1:])
    return meta, body


def split_sections(body: str) -> dict[str, str]:
    """本文を 4 つの固定セクションへ分割する（列0の完全一致で検出）。"""
    lines = body.split("\n")
    positions: list[tuple[int, str]] = []
    for i, line in enumerate(lines):
        stripped = line.strip()
        if stripped in SECTION_HEADERS:
            positions.append((i, stripped))
    sections = {h: "" for h in SECTION_HEADERS}
    for idx, (i, header) in enumerate(positions):
        start = i + 1
        stop = positions[idx + 1][0] if idx + 1 < len(positions) else len(lines)
        sections[header] = "\n".join(lines[start:stop]).strip("\n")
    return sections


def extract_summary_keys(section: str) -> tuple[str | None, str | None, list[str]]:
    """``## Summary Keys`` から (タイトル, 概要, 見出し一覧) を取り出す。"""
    title: str | None = None
    summary: str | None = None
    headings: list[str] = []
    for line in section.split("\n"):
        m = re.match(r"^\s*-\s*タイトル:\s*(.*)$", line)
        if m:
            title = m.group(1).strip() or None
            continue
        m = re.match(r"^\s*-\s*概要:\s*(.*)$", line)
        if m:
            summary = m.group(1).strip() or None
            continue
        m = re.match(r"^\s*-\s*見出し:\s*(.*)$", line)
        if m:
            value = m.group(1).strip()
            if value:
                headings.append(value)
    return title, summary, headings


def extract_headings(extracted: str) -> list[str]:
    """``## Extracted Content`` 内の Markdown 見出しを重複除去して返す（最大 40）。"""
    out: list[str] = []
    seen: set[str] = set()
    for line in extracted.split("\n"):
        m = re.match(r"^#{1,6}\s+(.+?)\s*$", line)
        if not m:
            continue
        heading = m.group(1).strip()
        if heading and heading not in seen:
            seen.add(heading)
            out.append(heading)
            if len(out) >= MAX_HEADINGS:
                break
    return out


def rewrite_link(raw: str, cur_id: str) -> dict | None:
    """本文リンク先（旧ルート絶対パス）を ``target_id`` へ写像する。

    - 画像 / icons_C2 / サンプルは資産なので破棄（None）
    - アンカーのみ（同一ページ内）は現ページ id を指す
    - ``.htm`` ページは ``<module_short>/<name>`` の id へ
    hash はリンクから分からないため path ではなく id を保存し、参照時に索引で解決する。
    """
    base = raw.strip()
    anchor: str | None = None
    if "#" in base:
        base, anchor = base.split("#", 1)
        anchor = anchor.strip() or None
    norm = base.replace("\\", "/")
    m = re.search(r"online/Japanese/([A-Za-z0-9]+_C2)/(.*)$", norm)
    if not m:
        if anchor:
            return {"target_id": cur_id, "anchor": anchor}
        return None
    mod, tail = m.group(1), m.group(2)
    low = tail.lower()
    if "images/" in low or "icons_c2/" in low or "samples/" in low:
        return None
    fname = tail.split("/")[-1]
    if not fname.lower().endswith(".htm"):
        if anchor:
            return {"target_id": cur_id, "anchor": anchor}
        return None
    name = fname[:-4]
    mod_short = mod[:-3] if mod.endswith("_C2") else mod
    return {"target_id": f"{mod_short}/{name}", "anchor": anchor}


def parse_page_links(links_section: str, cur_id: str) -> list[dict]:
    """``## Links`` からページ間リンクだけを ``{text, target_id, anchor}`` で返す。"""
    out: list[dict] = []
    for line in links_section.split("\n"):
        m = re.match(r"^\s*-\s*\((.*?)\)\s*->\s*(.+\S)\s*$", line)
        if not m:
            continue
        text, raw = m.group(1).strip(), m.group(2)
        ref = rewrite_link(raw, cur_id)
        if ref:
            out.append({"text": text, **ref})
            if len(out) >= MAX_LINKS:
                break
    return out


# --------------------------------------------------------------------------- #
# レコード生成
# --------------------------------------------------------------------------- #
def module_of(md_path: Path, source_root: Path) -> str:
    """``.../online/Japanese/<module>_C2/...`` から ``<module>_C2`` を得る。"""
    rel = md_path.relative_to(source_root)
    return rel.parts[0] if rel.parts else ""


def derive_id(module: str, source_name: str, ext: str) -> tuple[str, str, str]:
    """(id, module_short, name) を返す。id は hash 非依存で安定。"""
    module_short = module[:-3] if module.endswith("_C2") else module
    name = source_name
    if ext and name.endswith(ext):
        name = name[: -len(ext)]
    elif name.endswith(".htm"):
        name = name[:-4]
    return f"{module_short}/{name}", module_short, name


def build_record(
    md_path: Path,
    source_root: Path,
    meta: dict,
    sections: dict[str, str],
    with_links: bool,
    snippet_chars: int,
) -> dict:
    module = module_of(md_path, source_root)
    ext = meta.get("ext", ".htm")
    source_name = meta.get("source_name", md_path.name)
    rec_id, module_short, _name = derive_id(module, source_name, ext)
    info = module_dictionary.lookup(module)

    summary_title, summary_text, summary_headings = extract_summary_keys(sections["## Summary Keys"])
    extracted = sections["## Extracted Content"]
    headings = extract_headings(extracted)
    if not headings:
        headings = summary_headings[:MAX_HEADINGS]

    title = summary_title
    if not title and headings:
        title = headings[0]
    if not title:
        title = source_name

    summary = (summary_text or "").strip()
    if len(summary) > MAX_SUMMARY_CHARS:
        summary = summary[:MAX_SUMMARY_CHARS].rstrip() + "…"

    size_bytes = meta.get("size_bytes")
    try:
        size_bytes = int(size_bytes) if size_bytes is not None else None
    except (TypeError, ValueError):
        size_bytes = None

    rec = {
        "id": rec_id,
        "module": module,
        "module_short": module_short,
        "workbench": info["workbench"],
        "category_hint": info["category_hint"],
        "source_name": source_name,
        "title": title,
        "path": md_path.relative_to(ROOT).as_posix(),
        "headings": headings,
        "summary": summary,
        "tags": meta.get("tags", []) if isinstance(meta.get("tags"), list) else [],
        "language": meta.get("language", ""),
        "mtime": meta.get("mtime", ""),
        "size_bytes": size_bytes,
        "content_chars": len(extracted.strip()),
        "indexable": True,
    }
    if snippet_chars > 0:
        rec["snippet"] = extracted.strip()[:snippet_chars]
    if with_links:
        rec["links"] = parse_page_links(sections["## Links"], rec_id)
    return rec


# --------------------------------------------------------------------------- #
# modules.json 用の補助（best-effort validation ソース）
# --------------------------------------------------------------------------- #
def parse_manifest_htm_counts(control_dir: Path) -> dict[str, int]:
    """control/*.viewdoc.*.md のマニフェストから module ごとの .htm 行数を集計。"""
    counts: dict[str, int] = {}
    if not control_dir.is_dir():
        return counts
    line_re = re.compile(r"[\\/]online[\\/]Japanese[\\/]([A-Za-z0-9]+_C2)[\\/].*\.htm\b")
    for f in control_dir.glob("*.viewdoc.viewdoc.*.md"):
        try:
            meta, body = parse_front_matter(f.read_text(encoding="utf-8"))
            content = split_sections(body)["## Extracted Content"]
        except OSError:
            continue
        for line in content.split("\n"):
            m = line_re.search(line)
            if m:
                counts[m.group(1)] = counts.get(m.group(1), 0) + 1
    return counts


def ftindex_filelist_count(module_dir: Path) -> int | None:
    """<module>_C2/index/ftindex.json.*.md の FileList 長を返す（best-effort）。"""
    idx_dir = module_dir / "index"
    if not idx_dir.is_dir():
        return None
    for f in idx_dir.glob("ftindex.json.json.*.md"):
        try:
            _meta, body = parse_front_matter(f.read_text(encoding="utf-8"))
            content = split_sections(body)["## Extracted Content"]
        except OSError:
            return None
        m = re.search(r"```json\s*(\{.*\})\s*```", content, re.S)
        blob = m.group(1) if m else content.strip()
        try:
            data = json.loads(blob)
        except json.JSONDecodeError:
            return None
        for value in data.values():
            if isinstance(value, dict) and isinstance(value.get("FileList"), list):
                return len(value["FileList"])
    return None


# --------------------------------------------------------------------------- #
# ビルド本体
# --------------------------------------------------------------------------- #
@dataclass
class BuildStats:
    files_scanned: int = 0
    indexed: int = 0
    exclusion_reasons: dict[str, int] = field(default_factory=dict)
    by_module: dict[str, dict[str, int]] = field(default_factory=dict)
    md_by_module: dict[str, int] = field(default_factory=dict)
    reused: int = 0
    reparsed: int = 0

    def tally_exclude(self, module: str, reason: str) -> None:
        self.exclusion_reasons[reason] = self.exclusion_reasons.get(reason, 0) + 1
        bm = self.by_module.setdefault(module, {"scanned": 0, "indexed": 0, "excluded": 0})
        bm["excluded"] += 1

    def tally_index(self, module: str) -> None:
        self.indexed += 1
        bm = self.by_module.setdefault(module, {"scanned": 0, "indexed": 0, "excluded": 0})
        bm["indexed"] += 1


def iter_md_files(source_root: Path):
    """source_root 以下の ``*.md`` を (Path, stat) で列挙する。"""
    for dirpath, _dirnames, filenames in os.walk(source_root):
        for fn in filenames:
            if fn.endswith(".md"):
                p = Path(dirpath) / fn
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                yield p, st


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().replace(microsecond=0).isoformat()


def build(args: argparse.Namespace) -> int:
    source_root = Path(args.source).resolve()
    output_root = Path(args.output).resolve()
    catalog_dir = output_root / "catalog"
    stats_dir = output_root / "stats"
    index_path = catalog_dir / "procedures-index.jsonl"
    modules_path = catalog_dir / "modules.json"
    report_path = stats_dir / "build-report.json"
    state_path = output_root / ".build-state.json"

    if not source_root.is_dir():
        print(f"[error] source が見つかりません: {source_root}", file=sys.stderr)
        return 2
    catalog_dir.mkdir(parents=True, exist_ok=True)
    stats_dir.mkdir(parents=True, exist_ok=True)

    # 前回状態・前回索引の読み込み（増分ビルド用）
    prev_state: dict[str, list[int]] = {}
    prev_lines: dict[str, str] = {}
    incremental = False
    if not args.full and state_path.exists() and index_path.exists():
        try:
            prev_state = json.loads(state_path.read_text(encoding="utf-8"))
            for line in index_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    try:
                        prev_lines[json.loads(line)["path"]] = line
                    except (json.JSONDecodeError, KeyError):
                        continue
            incremental = True
        except OSError:
            prev_state, prev_lines, incremental = {}, {}, False

    started = now_iso()
    stats = BuildStats()
    records: list[dict] = []
    new_state: dict[str, list[int]] = {}
    excluded_rows: list[dict] = []  # --emit-excluded 用

    limit = args.limit if args.limit and args.limit > 0 else None

    for md_path, st in iter_md_files(source_root):
        if limit is not None and stats.files_scanned >= limit:
            break
        stats.files_scanned += 1
        rel = md_path.relative_to(ROOT).as_posix()
        module = module_of(md_path, source_root)
        stats.md_by_module[module] = stats.md_by_module.get(module, 0) + 1
        new_state[rel] = [st.st_mtime_ns, st.st_size]

        unchanged = incremental and prev_state.get(rel) == [st.st_mtime_ns, st.st_size]
        if unchanged and rel in prev_lines:
            records.append(json.loads(prev_lines[rel]))
            stats.reused += 1
            stats.tally_index(module)
            continue
        if unchanged and rel in prev_state:
            # 前回スキャン済みで索引対象外だったファイル → 再パースせず流用
            stats.reused += 1
            bm = stats.by_module.setdefault(module, {"scanned": 0, "indexed": 0, "excluded": 0})
            bm["excluded"] += 1
            continue

        # --- ここから実パース（新規 or 変更あり）---
        stats.reparsed += 1
        # 開かずに判定できる安いチェック（パス・ファイル名）
        excluded, reason = filters.is_excluded_path(rel)
        if excluded:
            stats.tally_exclude(module, reason)
            if args.emit_excluded:
                excluded_rows.append({"path": rel, "reason": reason})
            continue
        noisy, reason = filters.is_noise_filename(md_path.name)
        if noisy:
            stats.tally_exclude(module, reason)
            if args.emit_excluded:
                excluded_rows.append({"path": rel, "reason": reason})
            continue

        try:
            text = md_path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            stats.tally_exclude(module, "parse_error")
            continue
        meta, body = parse_front_matter(text)
        if not filters.is_indexable_category(meta.get("category", "")):
            stats.tally_exclude(module, "not_html_category")
            if args.emit_excluded:
                excluded_rows.append({"path": rel, "reason": "not_html_category"})
            continue
        if not filters.is_indexable_language(meta.get("language", "")):
            stats.tally_exclude(module, "language_excluded")
            continue
        sections = split_sections(body)
        ok, reason = filters.has_real_content(sections["## Extracted Content"], args.min_chars)
        if not ok:
            stats.tally_exclude(module, reason)
            if args.emit_excluded:
                excluded_rows.append({"path": rel, "reason": reason})
            continue

        rec = build_record(md_path, source_root, meta, sections, args.with_links, args.snippet_chars)
        records.append(rec)
        stats.tally_index(module)

    # 削除検出
    deleted = len(set(prev_state) - set(new_state)) if incremental else 0

    # 索引を id でソートして書き出し（full/incremental でバイト同一）
    records.sort(key=lambda r: r["id"])
    with index_path.open("w", encoding="utf-8", newline="\n") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    # modules.json（内部キーは report へ移してから書き出す）
    modules_json = build_modules_json(source_root, records, stats)

    # build-report.json
    finished = now_iso()
    report = {
        "tool": "knowledge-curator/build_index.py",
        "schema_version": 1,
        "mode": "incremental" if incremental else "full",
        "started_at": started,
        "finished_at": finished,
        "source_root": source_root.relative_to(ROOT).as_posix(),
        "output_root": output_root.relative_to(ROOT).as_posix(),
        "files_scanned": stats.files_scanned,
        "indexed": stats.indexed,
        "excluded": stats.files_scanned - stats.indexed,
        "exclusion_reasons": dict(sorted(stats.exclusion_reasons.items())),
        "unknown_modules": sorted(modules_json["_unknown_modules"]),
        "validation": {"mismatches": modules_json["_mismatches"]},
        "incremental": {"reused": stats.reused, "reparsed": stats.reparsed, "deleted": deleted},
        "note": (
            "incremental モードでは exclusion_reasons は再パースしたファイルのみ集計"
            if incremental
            else "full モード: 全ファイルを集計"
        ),
    }
    # 内部用キーを modules.json から除去
    modules_json.pop("_unknown_modules", None)
    modules_json.pop("_mismatches", None)
    modules_path.write_text(
        json.dumps(modules_json, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    report_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    # 状態保存
    state_path.write_text(json.dumps(new_state, ensure_ascii=False), encoding="utf-8")

    if args.emit_excluded:
        (stats_dir / "excluded.jsonl").write_text(
            "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in excluded_rows),
            encoding="utf-8",
        )

    print(
        f"[{report['mode']}] scanned={stats.files_scanned} indexed={stats.indexed} "
        f"excluded={report['excluded']} reused={stats.reused} reparsed={stats.reparsed} "
        f"deleted={deleted}"
    )
    print(f"  index : {index_path.relative_to(ROOT).as_posix()}")
    print(f"  report: {report_path.relative_to(ROOT).as_posix()}")
    return 0


def build_modules_json(source_root: Path, records: list[dict], stats: BuildStats) -> dict:
    """索引レコードとディレクトリ情報から modules.json を組み立てる。"""
    indexable_by_module: dict[str, list[str]] = {}
    for rec in records:
        indexable_by_module.setdefault(rec["module"], []).append(rec["id"])

    manifest_counts = parse_manifest_htm_counts(CONTROL_DIR)

    module_dirs = sorted(
        p.name for p in source_root.iterdir() if p.is_dir() and p.name.endswith("_C2")
    )
    modules_out = []
    unknown: list[str] = []
    mismatches: list[dict] = []
    for module in module_dirs:
        info = module_dictionary.lookup(module)
        ids = sorted(indexable_by_module.get(module, []))
        ft = ftindex_filelist_count(source_root / module)
        indexable_count = len(ids)
        # 実際に索引ページを持つ未知モジュールだけを「拡充対象」として記録する
        if not info["known"] and indexable_count > 0:
            unknown.append(module)
        validation = "ok"
        if ft is not None and indexable_count > ft:
            validation = "mismatch"
            mismatches.append({"module": module, "indexed": indexable_count, "ftindex": ft})
        modules_out.append(
            {
                "module": module,
                "module_short": module_dictionary.display_name(module),
                "workbench": info["workbench"],
                "category_hint": info["category_hint"],
                "known": info["known"],
                "indexable_count": indexable_count,
                "total_md": stats.md_by_module.get(module, 0),
                "ftindex_filelist_count": ft,
                "manifest_htm_count": manifest_counts.get(module),
                "validation": validation,
                "sample_ids": ids[:3],
            }
        )

    return {
        "generated_at": now_iso(),
        "source_root": source_root.relative_to(ROOT).as_posix(),
        "total_modules": len(module_dirs),
        "total_indexable": len(records),
        "modules": modules_out,
        "_unknown_modules": unknown,
        "_mismatches": mismatches,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="B32doc 索引ビルダー")
    p.add_argument("--source", default=str(DEFAULT_SOURCE), help="B32doc 日本語ヘルプのルート")
    p.add_argument("--output", default=str(DEFAULT_OUTPUT), help="索引出力ディレクトリ")
    p.add_argument("--min-chars", type=int, default=filters.MIN_CONTENT_CHARS, help="本文の最小文字数")
    p.add_argument("--with-links", action="store_true", help="ページ間リンクをレコードに含める")
    p.add_argument("--snippet-chars", type=int, default=0, help="本文スニペットの文字数（0=無効）")
    p.add_argument("--full", action="store_true", help="増分を無視してフルリビルド")
    p.add_argument("--emit-excluded", action="store_true", help="stats/excluded.jsonl も出力（デバッグ）")
    p.add_argument("--limit", type=int, default=0, help="N 件でスキャンを打ち切る（スモーク用）")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    return build(parse_args(argv))


if __name__ == "__main__":
    raise SystemExit(main())
