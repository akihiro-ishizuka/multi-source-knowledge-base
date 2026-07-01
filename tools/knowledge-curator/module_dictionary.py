#!/usr/bin/env python3
"""B32doc モジュールコード（例: ``prtug_C2``）とワークベンチ名の対応辞書。

CATIA V5 の各モジュールディレクトリ名は ``<code>_C2`` の形をとる。索引生成
（``build_index.py``）や昇格（``promote.py``）から参照され、モジュールを人が
読める「ワークベンチ名」へ写像する。未知のモジュールは索引化を止めず、
``known=False`` を返して ``build-report.json`` の ``unknown_modules`` へ記録する
（後から本辞書を拡充できるようにするため）。
"""
from __future__ import annotations

# モジュールコード（フルの ``*_C2`` 名）→ {workbench, category_hint}
# 三桜・設計効率化で優先的に使うモジュールを seed として収録する。
MODULES: dict[str, dict[str, str]] = {
    "basug_C2": {"workbench": "Infrastructure", "category_hint": "infrastructure"},
    "prtug_C2": {"workbench": "Part Design", "category_hint": "mechanical"},
    "sdgug_C2": {"workbench": "Generative Shape Design", "category_hint": "shape"},
    "pstug_C2": {"workbench": "Assembly Design", "category_hint": "assembly"},
    "asmug_C2": {"workbench": "Assembly Design", "category_hint": "assembly"},
    "draug_C2": {"workbench": "Drafting", "category_hint": "drafting"},
    "itfug_C2": {"workbench": "Data Exchange", "category_hint": "interop"},
    "bascuitf_C2": {"workbench": "Data Exchange", "category_hint": "interop"},
    "kinug_C2": {"workbench": "DMU Kinematics", "category_hint": "dmu"},
}


def lookup(module_code: str) -> dict:
    """モジュールコードから ``{workbench, category_hint, known}`` を返す。

    未知モジュールは ``workbench=None, category_hint="unknown", known=False``。
    索引化は継続し、呼び出し側で ``unknown_modules`` に記録する想定。
    """
    hit = MODULES.get(module_code)
    if hit:
        return {"workbench": hit["workbench"], "category_hint": hit["category_hint"], "known": True}
    return {"workbench": None, "category_hint": "unknown", "known": False}


def display_name(module_code: str) -> str:
    """workbench 名が無いときの表示フォールバック（例: ``sdgug_C2`` → ``sdgug``）。"""
    if module_code.endswith("_C2"):
        return module_code[:-3]
    return module_code


def workbench_slug(module_code: str) -> str:
    """curated 出力ディレクトリ用スラッグ。

    既知は workbench 名を小文字化しスペースを ``-`` に（``Part Design`` → ``part-design``）。
    未知は ``module_short``（``xyzug_C2`` → ``xyzug``）をそのまま使う。
    """
    info = lookup(module_code)
    workbench = info["workbench"]
    if workbench:
        return workbench.lower().replace(" ", "-").replace("/", "-")
    return display_name(module_code)
