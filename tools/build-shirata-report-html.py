"""docs/資料 の .md を読み、Markdown を HTML にレンダリングし考察を付与した自己完結 HTML を生成する。"""
from html import escape
from pathlib import Path

import markdown

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs" / "資料"
OUT = DOCS / "1217018_白田湧也_完全版レポート.html"

ORDER = [
    "1217018_105_20171108.md",
    "1217018_105_20180514.md",
    "1217018_105_20180607.md",
    "1217018_105_20180724.md",
    "1217018_105_20180731.md",
    "1217018_105_20180829.md",
    "1217018_105_20181115.md",
    "1217018_105_20181205.md",
    "1217018_105_20190521.md",
    "1217018_105_20220927.md",
    "光学シミュレータ自動化_反省1.md",
    "光学シミュレータ自動化_反省2.md",
    "光学シミュレータ自動化_反省3.md",
    "チェック報告についての始末書_20241115 1.md",
]

MD_EXTENSIONS = [
    "markdown.extensions.tables",
    "markdown.extensions.fenced_code",
    "markdown.extensions.nl2br",
    "markdown.extensions.sane_lists",
]

MD_EXTENSIONS_ANALYSIS = [
    "markdown.extensions.tables",
    "markdown.extensions.fenced_code",
    "markdown.extensions.sane_lists",
]

# 全体の傾向（Markdown。出典本文とは独立したメタ考察）
OVERALL_ANALYSIS = """
## 時系列で見える変化

- **2017〜2018年**は、面談記録上、**役割意識・コミュニケーション・説明の受け取り方・業務負荷**が重なる時期として読み取れる。一方で PDF の OCR 品質が低い月が多く、**手書き・解像度による欠損**があり、ここでの解釈は「補助線」に留まる必要がある。
- **光学シミュレータ自動化**（反省1〜3）は、技術要件・時間制約・仕様過多・体制を一貫して論じており、**長期プロジェクトが完遂に至らなかった理由**が本人・プロジェクト側で言語化されている。フォルダパス上の `a1217018` から、**同一社員の深い関与**と判断できる。
- **2022年**のメンター面談は、睡眠・体調・残業・人間関係・プライベートを問う定型設問に対し、いずれも「問題なし」「特になし」が中心。**2018年頃の緊張した記述との対比**が大きい。これは本人の変化・配置・支援・記録フォーマットの差など、**複数要因の合成**として捉えるのが妥当である。
- **2024年始末書**は、**運用監視における誤報**という別種のインシデントである。反省3で「明確な指示・ルーチンは比較的扱いやすい」と自己分類されている領域でも、**画面状態の取り違え**と**確認の省略**が起こりうることを示す。

## 通底しうるテーマ

1. **情報の正確な伝達** — 2018年は「相手に意図が伝わらない」「説明が現場と噛み合わない」という**受け手側の認知**が中心。2024年は「正常と報告すべきでない状況を正常と報告した」という**発信側の正確性**が中心。表層は異なるが、**いずれもコミュニケーション品質**に接続して読める。
2. **負荷と身体** — 肩こり・多忙の断片が見える。2022年は体調面の訴えなし。**負荷管理の見える化**は継続的論点になりうる。
3. **複雑性への対応** — 大型開発では要件と時間のトレードオフが破綻。個人の「苦手」自己申告（曖昧な指示・同時多処理・資料作成等）と**整合的**である一方、**単純作業でも確認を飛ばすと事故になりうる**点は、支援設計（チェックリスト強制ではなく**意味のある確認**）の検討材料になる。

## 本レポートの限界

- 一次資料は OCR／変換済みテキストであり、**氏名・番号・日付の誤認**が混じる。人事・懲戒の公式判断の代替にはならない。
- 考察は上記テキストに基づく**読み取り**であり、当事者・組織の正式見解ではない。
"""

PER_FILE_ANALYSIS: dict[str, str] = {
    "1217018_105_20171108.md": """
- **時点の意味**: 比較的早期の面談で、キャリア面の問い（次案件でプログラマー寄りを検討してよいか）が**明示されている**。役割探索の段階である。
- **支援の示唆**: 「面談の練習」という文言は、**自己開示・質疑応答の訓練**を含意しうる。技術配属だけでなく**対人スキル**への期待が読み取れる。
- **注意**: 入社年月日の OCR に揺れがあるため、**属性欄は原本で要確認**。
""",
    "1217018_105_20180514.md": """
- **資料状態**: 本文がほぼ抽出されておらず、**面談の実質はこのファイルからは判断不能**。
- **実務上**: トレンド分析に本ファイルを含める場合は**欠損**として扱い、PDF 原本または転記が必要。
""",
    "1217018_105_20180607.md": """
- **論点の核**: 「意識が薄い」「話が理解できない」「ピンポイントで答えられない」「現場理解が不十分」など、**認知・説明・傾聴の双方**にまたがる齟齬が記載されている。
- **解釈の余地**: 本人の理解力だけの問題ではなく、**説明の抽象度・文脈共有不足**が重なった結果としても読める。面談では**具体例ベースの対話**が有効になりうる。
- **業務文脈**: オンラインタイム・アフターケア等の固有名があり、**特定業務オンボーディング**の文脈と推測される。
""",
    "1217018_105_20180724.md": """
- **健康**: 肩こり等、**身体面の訴え**が表に出ている。長文手書きは画像品質で欠落。
- **考察**: 業務姿勢の話と**身体症状**が同時期に出ている場合、**デスクワーク負荷・姿勢・ストレス**の管理が副次的論点になりうる。原本の手書き部分で**具体的内容の補完**が望ましい。
""",
    "1217018_105_20180731.md": """
- **論点**: 職場環境について、説明の意味が理解できない・言葉だけで実態が伝わらない・現場と合わない感覚、といった**組織コミュニケーション**への訴えが中心。
- **建設的な要望**: 具体改善案、サポート、進捗共有、説明の仕方の改善——**相手側アクションを求める内容**が列挙されており、一方通行の不満ではなく**改善要求**として整理されている。
- **信頼性**: OCR で氏名・社員番号がブレるブロックがある。**人物同一性は他資料との突合**が安全。
""",
    "1217018_105_20180829.md": """
- **読み取り**: 断片的だが**業務の忙しさ**に触れる記述が含まれる。詳細は欠損が大きい。
- **位置づけ**: 2018年夏〜秋にかけての**負荷の高まり**の補助証拠として扱うのが妥当。
""",
    "1217018_105_20181115.md": """
- **内容**: 急な変化・多忙など、**環境の不安定さ／負荷**の示唆。今後の対応・課題への言及は手書き依存で一部のみ。
- **注意**: 面談日の年が OCR 誤認の可能性（2008 と出ているブロック）。**原本で日付検証**が必須。
""",
    "1217018_105_20181205.md": """
- **資料状態**: 実質的な面談本文が抽出されていない。**分析には使えない欠損月**とみなすべきである。
""",
    "1217018_105_20190521.md": """
- **資料状態**: OCR 失敗に加え、処理側のポリシーで**個人情報を理由に拒否されたブロック**が混在する例がある。
- **含意**: デジタルアーカイブでは**自動抽出だけに依存しない**設計が必要。人事記録は**原本または手入力の要約**が信頼の中心になる。
""",
    "1217018_105_20220927.md": """
- **トーン**: メンター面談の定型設問に対し、睡眠・体調・残業・人間関係・趣味・異動・要望がいずれも**ネガティブ要素なし**の回答。
- **対比**: 2018年の面談記録で顕在化していた**認知・説明・環境**のテーマが、ここでは**表面化していない**。「本当に問題が消えた」のか「質問が拾いにくい」のかは**この紙面だけでは切り分け不可**。
- **活用**: **リスクスクリーニング用のスナップショット**としては有用だが、深い評価には**行動観察・業務記録**の併用が望ましい。
""",
    "光学シミュレータ自動化_反省1.md": """
- **内容の性質**: 背景・目的・技術構成・トライアル結果・達成ギャップ・影響分析・今後展望まで、**エンジニアリング文脈で一貫した振り返り**。
- **技術的要点**: 単一導光棒では前進がある一方、**複数同時最適化と時間制約の両立**が破綻。輝度グラフ条件の同時充足の難しさが**具体的**に書かれている。
- **帰属**: 画面キャプチャパスに `a1217018` が含まれ、**本人が実装・検証に深く関与**したことの裏付けになる。
""",
    "光学シミュレータ自動化_反省2.md": """
- **管理視点**: 機能要件 98 件のうち未達の内訳、非機能（処理時間）、**直接的因果（CATIA 1周1時間・制御点数制限）**と**動機的因果（資料作成・課題の具体化・仕様過多）**の二分整理が明確。
- **教訓の方向性**: 撤退ライン、最小リリース、段階的拡張——**プロジェクトガバナンス**の言語化が進んでいる。
- **評価**: 失敗を**個人だけに帰せず、構造要因**まで含めて説明している点は、再発防止の議論に資する。
""",
    "光学シミュレータ自動化_反省3.md": """
- **自己認識**: 「できること／できないこと」を表形式で列挙し、**職務設計・配分**に接続しようとしている。失敗を**プロジェクト中止**まで含めて宣言している点は重い。
- **コミュニケーション**: 「報告フォーマットがあっても利用が難しい」という自己記述は、**形式整備だけでは足りない**支援（伴走・型の共同設計）を示唆する。
- **2024年との接続**: 始末書の事案は**別の業務（監視）**だが、「確認」「報告」の重要性は**ここでの自己分析と響き合う**。単に「ルーチン向き」と切ると**確認ステップの設計**が抜け落ちるリスクがある。
""",
    "チェック報告についての始末書_20241115 1.md": """
- **事案の性質**: 異常があったにもかかわらず「すべて正常」と報告した**報告義務違反**。原因として**監視画面の更新遅延**と**確認不足・判断の早計**を本人が記載。
- **システムと人**: 始末書内で**システム改善案**（自動更新・履歴・アラート）と**個人の再確認・研修**が並立しており、再発防止が**両輪**であることが明示されている。
- **組織的含意**: 「見えている画面＝真実」とは限らない運用では、**手順書に「更新反映の確認」**を組み込む、ダブルチェックのタイミングを定義する、など**運用設計**の見直しが論点になる。
""",
}


def prepare_markdown(raw: str) -> str:
    """PPTX 由来の \\n リテラルと OCR ブロック記法をレンダリングしやすくする。"""
    s = raw.replace("\\n", "\n")
    s = s.replace("*[Image OCR]", "\n\n**［Image OCR］**\n\n")
    s = s.replace("[End OCR]*", "\n\n---\n\n")
    return s


def render_markdown(text: str) -> str:
    return markdown.markdown(
        prepare_markdown(text),
        extensions=MD_EXTENSIONS,
        output_format="html",
    )


def render_analysis_html(text: str) -> str:
    """考察用（OCR 置換なし）。"""
    return markdown.markdown(
        text.strip(),
        extensions=MD_EXTENSIONS_ANALYSIS,
        output_format="html",
    )


def section(fname: str, body_md: str) -> str:
    title = escape(fname)
    inner = render_markdown(body_md)
    sid = escape(fname.replace(" ", "_"), quote=True)
    analysis_md = PER_FILE_ANALYSIS.get(fname)
    if analysis_md is None:
        analysis_md = "（この出典用の考察テキストが未定義です。`build-shirata-report-html.py` の `PER_FILE_ANALYSIS` を更新してください。）"
    analysis_html = render_analysis_html(analysis_md)
    return f"""    <section class="source" id="{sid}">
      <h2 class="src-title">出典: <code>{title}</code></h2>
      <div class="md-content">
{inner}
      </div>
      <aside class="analysis-box" aria-label="考察">
        <h3 class="analysis-heading">考察</h3>
        <div class="md-content">
{analysis_html}
        </div>
      </aside>
    </section>
"""


def main():
    parts = []
    missing = []
    for name in ORDER:
        p = DOCS / name
        if not p.exists():
            missing.append(name)
            continue
        text = p.read_text(encoding="utf-8")
        parts.append(section(name, text))

    nav_items = [
        '      <li><a href="#overall-trend"><strong>全体の傾向と考察</strong></a></li>'
    ]
    for name in ORDER:
        if (DOCS / name).exists():
            nid = escape(name.replace(" ", "_"), quote=True)
            nav_items.append(f'      <li><a href="#{nid}">{escape(name)}</a></li>')

    miss_block = ""
    if missing:
        miss_block = (
            '<div class="warn"><strong>未検出ファイル:</strong> '
            + ", ".join(escape(m) for m in missing)
            + "</div>"
        )

    overall_html = render_analysis_html(OVERALL_ANALYSIS)

    html = f"""<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>資料引用集 — 1217018 関連（本文＋考察）</title>
  <style>
    :root {{
      --bg: #f0f2f5;
      --card: #fff;
      --text: #1a1d26;
      --muted: #5c6370;
      --accent: #1a5270;
      --border: #d8dde6;
      --analysis-bg: #f0f7fc;
      --overall-bg: #f5f9f0;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font-family: "Segoe UI", "Hiragino Sans", "Hiragino Kaku Gothic ProN", Meiryo, sans-serif;
      font-size: 15px;
      line-height: 1.55;
      color: var(--text);
      background: var(--bg);
    }}
    .wrap {{ max-width: 56rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }}
    header {{
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.25rem 1.5rem;
      margin-bottom: 1.25rem;
    }}
    h1 {{ margin: 0 0 0.5rem; font-size: 1.35rem; color: var(--accent); }}
    .lead {{ margin: 0; color: var(--muted); font-size: 0.95rem; }}
    nav {{
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.25rem;
      margin-bottom: 1.25rem;
    }}
    nav h2 {{ margin: 0 0 0.5rem; font-size: 1rem; color: var(--accent); }}
    nav ul {{ margin: 0; padding-left: 1.2rem; }}
    nav li {{ margin: 0.2rem 0; }}
    nav a {{ color: var(--accent); }}
    section.overall {{
      background: var(--overall-bg);
      border: 1px solid #c5d9b8;
      border-radius: 10px;
      padding: 1.15rem 1.35rem 1.35rem;
      margin-bottom: 1.35rem;
    }}
    section.overall > h2 {{
      margin: 0 0 0.85rem;
      font-size: 1.15rem;
      color: #2d5a1f;
      border-bottom: 2px solid #b8d4a8;
      padding-bottom: 0.35rem;
    }}
    section.source {{
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.25rem 1.5rem;
      margin-bottom: 1rem;
    }}
    h2.src-title {{
      margin: 0 0 1rem;
      font-size: 0.95rem;
      font-weight: 600;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.35rem;
    }}
    h2.src-title code {{ font-size: 0.9em; color: #333; }}
    .md-content {{
      font-size: 0.95rem;
      line-height: 1.65;
    }}
    .md-content > *:first-child {{ margin-top: 0; }}
    .md-content h1 {{ font-size: 1.25rem; color: var(--accent); margin: 1.25rem 0 0.5rem; }}
    .md-content h2 {{ font-size: 1.1rem; margin: 1.1rem 0 0.45rem; color: #243040; }}
    .md-content h3 {{ font-size: 1rem; margin: 0.9rem 0 0.35rem; }}
    .md-content p {{ margin: 0 0 0.65rem; }}
    .md-content ul, .md-content ol {{ margin: 0 0 0.65rem; padding-left: 1.35rem; }}
    .md-content li {{ margin-bottom: 0.25rem; }}
    .md-content hr {{
      margin: 1rem 0;
      border: none;
      border-top: 1px dashed #b8c0d0;
    }}
    .md-content strong {{ font-weight: 600; }}
    .md-content table {{
      width: 100%;
      border-collapse: collapse;
      font-size: 0.88rem;
      margin: 0.75rem 0 1rem;
    }}
    .md-content th, .md-content td {{
      border: 1px solid var(--border);
      padding: 0.4rem 0.55rem;
      vertical-align: top;
    }}
    .md-content th {{ background: #eef2f7; font-weight: 600; }}
    .md-content tr:nth-child(even) td {{ background: #fafbfc; }}
    .md-content pre, .md-content code {{
      font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
      font-size: 0.86em;
    }}
    .md-content pre {{
      background: #f4f6f9;
      border: 1px solid var(--border);
      padding: 0.65rem 0.85rem;
      border-radius: 6px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }}
    .md-content code {{ background: #eef1f5; padding: 0.1em 0.35em; border-radius: 4px; }}
    .md-content pre code {{ background: none; padding: 0; }}
    .analysis-box {{
      margin-top: 1.35rem;
      padding: 1rem 1.15rem 1.1rem;
      background: var(--analysis-bg);
      border-left: 4px solid var(--accent);
      border-radius: 0 8px 8px 0;
    }}
    .analysis-heading {{
      margin: 0 0 0.6rem;
      font-size: 1rem;
      font-weight: 700;
      color: var(--accent);
    }}
    .warn {{
      background: #fff8e6;
      border: 1px solid #e6c200;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      margin-bottom: 1rem;
      font-size: 0.9rem;
    }}
    footer {{
      margin-top: 2rem;
      font-size: 0.8rem;
      color: var(--muted);
      text-align: center;
    }}
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>資料引用集（本文＋考察）</h1>
      <p class="lead">
        <code>docs\\資料</code> 内の各 .md を Markdown として表示し、続けて<strong>当該出典に対する考察</strong>を記載しています。
        冒頭に<strong>全体の傾向と考察</strong>があります。考察はテキスト資料の読み取りに基づくものであり、公式の人事判断ではありません。
      </p>
    </header>
{miss_block}
    <nav>
      <h2>目次</h2>
      <ul>
{chr(10).join(nav_items)}
      </ul>
    </nav>
    <section class="overall" id="overall-trend">
      <h2>全体の傾向と考察</h2>
      <div class="md-content">
{overall_html}
      </div>
    </section>
{chr(10).join(parts)}
    <footer>
      再生成: <code>python tools\\build-shirata-report-html.py</code>（要: <code>pip install markdown</code>）／考察文はスクリプト内 <code>OVERALL_ANALYSIS</code> および <code>PER_FILE_ANALYSIS</code> で編集できます。
    </footer>
  </div>
</body>
</html>
"""

    OUT.write_text(html, encoding="utf-8")
    print("Wrote", OUT)


if __name__ == "__main__":
    main()
