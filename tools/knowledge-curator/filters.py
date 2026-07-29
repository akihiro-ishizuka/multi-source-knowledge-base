#!/usr/bin/env python3
"""B32doc ページを索引化するか否かを判定する述語群。

``build_index.py`` から呼ばれる。判定結果 ``Decision.reason`` は
``build-report.json`` の ``exclusion_reasons`` のキーと一致させる（集計のため）。
安い判定から順に短絡評価し、最初の失敗理由を返す。
"""
from __future__ import annotations

from dataclasses import dataclass

# パスに含まれていたら除外するセグメント（POSIX 形式のワークスペース相対パスで判定）
EXCLUDED_PATH_SEGMENTS = ("/icons_C2/", "/images/", "/samples/", "/control/", "/navigation/")
# ファイル名で除外する部分一致（大小無視）。
# source_name（例 ``prtugCATIAtoc.htm`` / ``default.htm``）にも、ディスク上の
# ファイル名（例 ``prtugCATIAtoc.htm.htm.<hash>.md``）にも同じ判定が効くよう
# ``.htm`` を含めた形にする。``toc.htm`` にすることで ``protocol`` 等の誤爆を避ける。
NOISE_FILENAME_SUBSTR = ("toc.htm", "default.htm")
# 索引化対象の front matter 値
INDEXABLE_CATEGORIES = {"html"}
INDEXABLE_LANGUAGES = {"ja", "mixed"}
# 空コンテンツ marker（原本の Extracted Content が空のときの正確な文字列）
EMPTY_CONTENT_MARKER = "(抽出されたコンテンツなし)"
MIN_CONTENT_CHARS = 200


@dataclass(frozen=True)
class Decision:
    """索引化判定。``indexable=False`` のとき ``reason`` に除外理由キーを持つ。"""

    indexable: bool
    reason: str | None  # exclusion_reasons のキー


def is_indexable_category(category: str) -> bool:
    return category in INDEXABLE_CATEGORIES


def is_indexable_language(language: str) -> bool:
    return language in INDEXABLE_LANGUAGES


def is_excluded_path(rel_posix: str) -> tuple[bool, str | None]:
    """ノイズディレクトリ配下なら ``(True, "path_excluded")``。"""
    for seg in EXCLUDED_PATH_SEGMENTS:
        if seg in rel_posix:
            return True, "path_excluded"
    return False, None


def is_noise_filename(name: str) -> tuple[bool, str | None]:
    """目次（TOC）ページ・ランディング（default）ページなら ``(True, "toc_or_default")``。

    ``name`` は front matter の ``source_name`` でも、ディスク上のファイル名でも可。
    """
    lowered = name.lower()
    for sub in NOISE_FILENAME_SUBSTR:
        if sub in lowered:
            return True, "toc_or_default"
    return False, None


def has_real_content(extracted: str, min_chars: int = MIN_CONTENT_CHARS) -> tuple[bool, str | None]:
    """本文が空 marker でなく、かつ十分な長さがあるか。"""
    stripped = extracted.strip()
    if not stripped or stripped == EMPTY_CONTENT_MARKER:
        return False, "empty_content"
    if len(stripped) < min_chars:
        return False, "too_short"
    return True, None


def decide(meta: dict, extracted: str, rel_posix: str, min_chars: int = MIN_CONTENT_CHARS) -> Decision:
    """索引化可否を安い順に短絡評価して返す。

    Parameters
    ----------
    meta : dict
        front matter（``category``, ``language``, ``source_name`` を参照）
    extracted : str
        本文 ``## Extracted Content`` セクションのテキスト
    rel_posix : str
        ワークスペース相対の POSIX パス
    """
    if not is_indexable_category(meta.get("category", "")):
        return Decision(False, "not_html_category")

    excluded, reason = is_excluded_path(rel_posix)
    if excluded:
        return Decision(False, reason)

    noisy, reason = is_noise_filename(meta.get("source_name", ""))
    if noisy:
        return Decision(False, reason)

    if not is_indexable_language(meta.get("language", "")):
        return Decision(False, "language_excluded")

    ok, reason = has_real_content(extracted, min_chars)
    if not ok:
        return Decision(False, reason)

    return Decision(True, None)
