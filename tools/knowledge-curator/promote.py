#!/usr/bin/env python3
"""索引済み B32doc ページを 1 件 ``curated/procedures/`` へ昇格（ドラフト生成）する。

``procedures-index.jsonl`` から ``--id`` に一致する行を探し、原本 MD を読んで
``templates/curated-procedure.md`` を埋めたドラフトを書き出す。人が本文を整形し、
``status: draft`` → ``reviewed`` にして完成させる想定。原本は編集しない。

使い方:
    python tools/knowledge-curator/promote.py --id prtug/prtugbt0501
    python tools/knowledge-curator/promote.py --id prtug/prtugbt0501 --dry-run
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path

import build_index
import module_dictionary

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_INDEX = ROOT / "docs" / "knowledge" / "generated" / "b32doc" / "catalog" / "procedures-index.jsonl"
DEFAULT_CURATED_DIR = ROOT / "docs" / "knowledge" / "curated" / "procedures"
TEMPLATE_PATH = Path(__file__).resolve().parent / "templates" / "curated-procedure.md"


def find_record(index_path: Path, target_id: str) -> dict | None:
    """索引を stream 走査して id 一致レコードを返す。"""
    with index_path.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if rec.get("id") == target_id:
                return rec
    return None


def render_tags(tags: list[str]) -> str:
    if not tags:
        return "[]"
    return "[" + ", ".join(f'"{t}"' for t in tags) + "]"


def render_related(links: list[dict]) -> str:
    if not links:
        return "- （なし）"
    out = []
    for link in links:
        text = link.get("text") or link.get("target_id", "")
        target = link.get("target_id", "")
        anchor = link.get("anchor")
        suffix = f"#{anchor}" if anchor else ""
        out.append(f"- {text} → `{target}{suffix}`")
    return "\n".join(out)


def build_draft(rec: dict) -> tuple[str, Path]:
    """(ドラフト本文, 出力先パス) を返す。"""
    md_path = ROOT / rec["path"]
    if not md_path.exists():
        raise FileNotFoundError(f"原本が見つかりません: {rec['path']}")
    meta, body = build_index.parse_front_matter(md_path.read_text(encoding="utf-8"))
    sections = build_index.split_sections(body)
    extracted = sections["## Extracted Content"].strip() or "（原本に本文なし）"
    links = build_index.parse_page_links(sections["## Links"], rec["id"])

    template = TEMPLATE_PATH.read_text(encoding="utf-8")
    replacements = {
        "{{title}}": rec.get("title", rec["id"]),
        "{{workbench}}": rec.get("workbench") or module_dictionary.display_name(rec["module"]),
        "{{module}}": rec["module"],
        "{{source_id}}": rec["id"],
        "{{source_path}}": rec["path"],
        "{{original_language}}": rec.get("language", ""),
        "{{tags}}": render_tags(rec.get("tags", [])),
        "{{created}}": date.today().isoformat(),
        "{{extracted}}": extracted,
        "{{related}}": render_related(links),
    }
    draft = template
    for key, value in replacements.items():
        draft = draft.replace(key, value)

    slug = module_dictionary.workbench_slug(rec["module"])
    name = rec["source_name"]
    for ext in (".htm", ".html"):
        if name.endswith(ext):
            name = name[: -len(ext)]
            break
    out_path = DEFAULT_CURATED_DIR / slug / f"{name}.md"
    return draft, out_path


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="B32doc ページを curated へ昇格")
    p.add_argument("--id", required=True, help="索引の id（例: prtug/prtugbt0501）")
    p.add_argument("--index", default=str(DEFAULT_INDEX), help="procedures-index.jsonl のパス")
    p.add_argument("--output-dir", default=str(DEFAULT_CURATED_DIR), help="curated 出力ルート")
    p.add_argument("--dry-run", action="store_true", help="書き込まずプレビューのみ")
    p.add_argument("--force", action="store_true", help="既存ファイルを上書き")
    args = p.parse_args(argv)

    index_path = Path(args.index)
    if not index_path.exists():
        print(
            f"[error] 索引が見つかりません: {index_path}\n"
            "  先に `python tools/knowledge-curator/build_index.py` を実行してください。",
            file=sys.stderr,
        )
        return 2

    rec = find_record(index_path, args.id)
    if rec is None:
        print(
            f"[error] id が索引にありません: {args.id}\n"
            "  jq 'select(.id|test(\"...\"))' で候補を確認してください。",
            file=sys.stderr,
        )
        return 1

    try:
        draft, out_path = build_draft(rec)
    except FileNotFoundError as exc:
        print(f"[error] {exc}", file=sys.stderr)
        return 1

    # --output-dir 上書き対応
    if args.output_dir:
        out_path = Path(args.output_dir) / out_path.relative_to(DEFAULT_CURATED_DIR)

    if args.dry_run:
        print(f"[dry-run] 生成予定: {out_path.relative_to(ROOT).as_posix() if out_path.is_relative_to(ROOT) else out_path}")
        print("-" * 60)
        preview = draft.splitlines()
        print("\n".join(preview[:40]))
        if len(preview) > 40:
            print(f"... （残り {len(preview) - 40} 行を省略）")
        return 0

    if out_path.exists() and not args.force:
        print(
            f"[error] 既に存在します（--force で上書き）: {out_path.relative_to(ROOT).as_posix()}",
            file=sys.stderr,
        )
        return 1
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(draft, encoding="utf-8")
    print(f"[ok] 昇格ドラフトを作成: {out_path.relative_to(ROOT).as_posix()}")
    print("  本文を整形し、front matter の status を reviewed にしてください。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
