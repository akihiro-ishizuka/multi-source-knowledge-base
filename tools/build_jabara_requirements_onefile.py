#!/usr/bin/env python3
"""蛇腹要件を 1 ファイルに統合（引用連結）するビルドスクリプト。

5 層構造の各正規ファイルを読み順どおりに連結し、
リンクを辿らなくても全要件を通読できる単一ファイルを生成する。

  出力: 要件/要件_統合版.md  （自動生成・直接編集しない）

各ソースの見出しは 1 段デモート（# → ##）して章として入れ子化する。
フェンス付きコードブロック内の # 行はデモートしない。
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQ = ROOT / "docs/チーム内定例/設計効率化/三桜工業様/蛇腹形状の自動設計/要件"
OUT = REQ / "要件_統合版.md"

# (パート見出し, ソース相対パス)
PARTS: list[tuple[str, str]] = [
    ("01_ドメイン｜設計製造ルール（TUBE/PAT・閾値・WARN/FAIL）", "01_ドメイン/設計製造ルール.md"),
    ("01_ドメイン｜ブロック仕様（命名規則・物理仕様・描画・REQ-SPEC）", "01_ドメイン/ブロック仕様.md"),
    ("01_ドメイン｜前提知識", "01_ドメイン/前提知識.md"),
    ("02_機能要件｜抽出（REQ-EXTRACT / REQ-DATA）", "02_機能要件/抽出.md"),
    ("02_機能要件｜提案と評価（REQ-EVAL）", "02_機能要件/提案と評価.md"),
    ("02_機能要件｜編集と表示（REQ-DISP）", "02_機能要件/編集と表示.md"),
    ("02_機能要件｜出力（REQ-OUT）", "02_機能要件/出力.md"),
    ("02_機能要件｜非機能と運用（REQ-NFR / REQ-UI / REQ-QA）", "02_機能要件/非機能と運用.md"),
]


def neutralize_relative_links(text: str) -> str:
    """相対パスリンク（./ や ../）をプレーンテキスト化する。

    統合版は全文が 1 ファイルに含まれるため、ファイル間リンクは不要。
    http(s) リンクと見出しアンカー（#...）はそのまま残す。
    """
    return re.sub(r"\[([^\]]+)\]\((\.\.?/[^)]*)\)", r"\1", text)


def strip_frontmatter(text: str) -> str:
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            return text[end + 4:].lstrip("\n")
    return text


def strip_fulfillment_status(text: str) -> str:
    """充足状況・対応状況の記述を除去（正本は 要件_充足状況.md）。"""
    lines_out: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if re.match(r"^- \*\*対応状況\*\*:", stripped):
            continue
        if re.match(r"^- 対応状況:", stripped):
            continue
        if "**対応状況**" in line:
            line = re.sub(r"\s*/\s*\*\*対応状況\*\*:.*$", "", line)
        if "対応状況" in line:
            line = re.sub(r"[。\.]?\s*対応状況[:：].*$", "", line)
            line = re.sub(r"詳細・対応状況は", "詳細は", line)
            line = re.sub(
                r" および 03_実装トラッキング/要件一覧\.md を参照。",
                " を参照。充足状況は 要件_充足状況.md を参照。",
                line,
            )
        line = line.replace(
            "**概要 / 詳細 / 優先度 / 対応状況 / 根拠**",
            "**概要 / 詳細 / 優先度 / 根拠**",
        )
        line = line.replace(
            "実装状況の一覧: 03_実装トラッキング/要件一覧.md",
            "充足状況: [要件_充足状況.md](./要件_充足状況.md)",
        )
        line = line.replace(
            "実装トラッキングは 03_実装トラッキング/要件一覧.md",
            "充足状況は [要件_充足状況.md](./要件_充足状況.md)",
        )
        line = line.replace(
            "実装基盤の移行状況は 03_実装トラッキング/要件一覧.md を参照",
            "移行状況は [要件_充足状況.md](./要件_充足状況.md) を参照",
        )
        lines_out.append(line)
    return "\n".join(lines_out)


def demote_headings(text: str) -> str:
    """フェンス外の見出しを 2 段下げる（# -> ###）。パート見出し ## の配下に入れ子化。"""
    out: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if re.match(r"^\s*```", line):
            in_fence = not in_fence
            out.append(line)
            continue
        if not in_fence and re.match(r"^#{1,4}\s", line):
            out.append("##" + line)
        else:
            out.append(line)
    return "\n".join(out)


def slug_anchor(title: str) -> str:
    # GitHub/esa 風のアンカー（空白→-、記号除去は最小限）
    a = title.strip().lower()
    a = a.replace(" ", "-")
    for ch in "（）()｜|・/、。:：":
        a = a.replace(ch, "")
    return a


def main() -> None:
    lines: list[str] = []
    lines.append("---")
    lines.append('title: "要件 統合版（1ファイル）"')
    lines.append('date: "2026-06-13"')
    lines.append('updated_at: "2026-06-13"')
    lines.append('author: "abist_ishizuka"')
    lines.append('updated_by: "abist_ishizuka"')
    lines.append('category: "設計効率化/三桜工業様/蛇腹形状の自動設計/要件"')
    lines.append("tags: []")
    lines.append("post_number: 4912")
    lines.append('url: "https://abist.esa.io/posts/4912"')
    lines.append("---")
    lines.append("")
    lines.append("# 蛇腹形状の自動設計 — 要件 統合版（1 ファイル通読用）")
    lines.append("")
    lines.append(
        "> **本ファイルは自動生成です（`tools/build_jabara_requirements_onefile.py`）。直接編集しないでください。**"
    )
    lines.append(
        "> 編集は各正規ファイル（`01_ドメイン/` `02_機能要件/` `03_実装トラッキング/`）で行い、再生成します。"
    )
    lines.append("> ナビゲーション用の入口は [README.md](./README.md)。")
    lines.append(
        "> 要件の充足状況（実装トラッキング）は [要件_充足状況.md](./要件_充足状況.md) を参照（本ファイルには記載しない）。"
    )
    lines.append("")
    lines.append("## 目次")
    lines.append("")
    for i, (title, _src) in enumerate(PARTS, 1):
        lines.append(f"{i}. [{title}](#{slug_anchor(title)})")
    lines.append("")

    for title, src in PARTS:
        body = strip_frontmatter((REQ / src).read_text(encoding="utf-8"))
        body = strip_fulfillment_status(body)
        body = neutralize_relative_links(body)
        body = demote_headings(body)
        lines.append("")
        lines.append("---")
        lines.append("")
        lines.append(f"## {title}")
        lines.append("")
        lines.append(f"> 出典（正規ファイル）: `{src}`")
        lines.append("")
        lines.append(body.rstrip())
        lines.append("")

    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}  ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
