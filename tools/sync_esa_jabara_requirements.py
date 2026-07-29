#!/usr/bin/env python3
"""蛇腹要件フォルダ再構成に伴う esa 同期スクリプト。

Phase 4（esa 同期・投稿維持／URL 不変）:
  - #4782  要件まとめ        ← 01_ドメイン/設計製造ルール.md
  - #4710  要件一覧          ← 03_実装トラッキング/要件一覧.md
  - #4135  追加要件定義書    ← 追加要件定義書.md（索引化された旧パス stub）

既存 tools/update_esa_post_4135.py と同じ API パターン。
**外部公開（esa への PATCH）を伴うため、既定は dry-run。実反映は `--apply` を付与する。**
特に #4135 は本文を索引へ短縮する破壊的更新（全文は アーカイブ/追加要件定義書_積層版.md に保管済み）。

使い方:
  python tools/sync_esa_jabara_requirements.py                 # dry-run（差分プレビュー）
  python tools/sync_esa_jabara_requirements.py --apply         # 全 3 ポストを PATCH
  python tools/sync_esa_jabara_requirements.py --apply --only 4782 4710
"""
from __future__ import annotations

import argparse
import json
import os
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQ = ROOT / "docs/チーム内定例/設計効率化/三桜工業様/蛇腹形状の自動設計/要件"
ENV_PATH = ROOT / ".env"

# post_number -> (本文ソース, コミットメッセージ)
TARGETS: dict[int, tuple[Path, str]] = {
    4782: (
        REQ / "01_ドメイン/設計製造ルール.md",
        "フォルダ再構成: 設計製造ルール（ドメイン正本）化・REQ-RULE-010/011 追記",
    ),
    4710: (
        REQ / "03_実装トラッキング/要件一覧.md",
        "フォルダ再構成: 要件一覧を次期版（suggestion_core/pattern_editor/catia extractor）中心に刷新",
    ),
    4135: (
        REQ / "（移行済み）追加要件定義書.md",  # 索引化された旧パス stub（全文は アーカイブ/追加要件定義書_積層版.md）
        "フォルダ再構成: 本文を 02_機能要件 への索引へ短縮（全文は積層版アーカイブへ）",
    ),
    4912: (
        REQ / "要件_統合版.md",  # 自動生成（tools/build_jabara_requirements_onefile.py）
        "要件 統合版: PAT-005 在庫依存の谷つなぎ例外追加（#203 / esa #5031）",
    ),
    4913: (
        REQ / "要件_充足状況.md",
        "要件充足状況: PAT-005 在庫例外（#203）を反映",
    ),
    5031: (
        ROOT / "docs/チーム内定例/設計効率化/三桜工業様/蛇腹形状の自動設計/納品/202606納品/5031_回答_三桜様指摘.md",
        "三桜様指摘回答: ±10mm整理（#202）・在庫例外（#203）・曲げ(R)中心Q&A",
    ),
}


def load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    if not ENV_PATH.exists():
        return env
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def strip_frontmatter(text: str) -> str:
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            return text[end + 4:].lstrip("\n")
    return text


def patch_post(team: str, token: str, post_number: int, body: str, message: str) -> dict:
    payload = {"post": {"body_md": body, "message": message}}
    url = f"https://api.esa.io/v1/teams/{team}/posts/{post_number}"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="PATCH",
    )
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="実際に esa へ PATCH する（既定は dry-run）")
    parser.add_argument(
        "--only",
        nargs="*",
        type=int,
        default=list(TARGETS),
        help="対象 post_number を限定（既定: 4782 4710 4135）",
    )
    args = parser.parse_args()

    env = load_env()
    token = env.get("ESA_ACCESS_TOKEN", os.environ.get("ESA_ACCESS_TOKEN", ""))
    team = env.get("ESA_TEAM_NAME", os.environ.get("ESA_TEAM_NAME", "abist"))

    for post_number in args.only:
        md_path, message = TARGETS[post_number]
        if not md_path.exists():
            raise SystemExit(f"source not found: {md_path}")
        body = strip_frontmatter(md_path.read_text(encoding="utf-8"))
        print(f"# esa #{post_number}  <- {md_path.relative_to(ROOT)}  ({len(body)} chars)")
        print(f"  message: {message}")
        if not args.apply:
            print("  [dry-run] --apply 未指定のため送信しません")
            continue
        if not token:
            raise SystemExit("ESA_ACCESS_TOKEN not set in .env")
        data = patch_post(team, token, post_number, body, message)
        print(json.dumps({"url": data.get("url"), "updated_at": data.get("updated_at")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
