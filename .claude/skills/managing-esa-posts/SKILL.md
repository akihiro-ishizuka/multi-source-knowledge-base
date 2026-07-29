---
name: managing-esa-posts
description: Use when reading, updating, creating, or searching esa (abist.esa.io) posts — e.g. the user pastes an esa URL or #番号 and wants its content, asks to update/patch an esa 記事, publish a local Markdown to esa, or find posts by category/keyword. Covers this repo's tools/*.py esa scripts and the .env token.
---

# Managing esa Posts

## Overview

This repo mirrors the team's **esa** wiki (`abist.esa.io`). Each `docs/**.md` carries `post_number` / `url` in its frontmatter linking it to an esa 記事. Reusable Python scripts in `tools/` wrap the esa API; auth comes from `.env` (`ESA_ACCESS_TOKEN`, `ESA_TEAM_NAME`, default team `abist`). **Never print the token.**

**Do not hand-roll `curl`/`urllib` calls or re-read the token** — use the four scripts below. They already load `.env`, strip frontmatter, and handle categories/links.

## Prerequisites

- `.env` at repo root with `ESA_ACCESS_TOKEN=...` (already present). Scripts fail with `ESA_ACCESS_TOKEN not set` if missing.
- **Run Python as `py`** on this Windows env (`python` is often not on PATH → "Python was not found"). Fallback: `python3`.
- Run from repo root (`c:/Temp/multi-source-knowledge-base`).

## Quick Reference

| Task | Command | Output |
|------|---------|--------|
| **Read** a post | `py tools/fetch_esa_post.py <番号>` | metadata JSON to stdout; **body → `bk/.esa_<番号>_body.md`** |
| **Update** a post | `py tools/patch_esa_post.py <番号> <md_path> -m "更新メッセージ"` | sends body only (frontmatter auto-stripped) |
| **Create** a post | `py tools/publish_esa_post.py <md_path> [-m "初回公開"] [--wip]` | new 記事 from frontmatter; writes `post_number`/`url` back to the file |
| **Search** posts | `py tools/_search_esa.py '<esaクエリ>'` | results → `bk/_esa_search.json` |

## Workflows

### Read an esa post (URL or #番号 given)
```
py tools/fetch_esa_post.py 5069
```
Then `Read` the generated `bk/.esa_<番号>_body.md`. Do NOT `WebFetch` esa URLs — they need auth and won't render.

### Update an existing post
1. Edit the local `.md` (or write the new body to any file).
2. `py tools/patch_esa_post.py 5081 docs/.../操作手順.md -m "マウントメニュー追記"`

Only `body_md` is sent; the `-m` message becomes the esa 更新履歴 comment. **Frontmatter is stripped** — changing `title`/`category` locally does NOT move/rename the esa 記事 (that needs a different API field).

### Publish a new local Markdown as an esa post
The file needs frontmatter `title`, `category` (= esa folder path), `tags`, and an **empty** `post_number:` / `url:`.
```
py tools/publish_esa_post.py "docs/.../新規資料.md" -m "初回公開"
py tools/publish_esa_post.py a.md b.md --wip     # 下書き(WIP) instead of Ship it
```
It skips files that already have a `post_number` (重複公開防止), converts local `[..](./x.md)` links to esa URLs when the target has a `post_number`, and writes the new `post_number`/`url` back into the local frontmatter.

### Search posts
esa query syntax — category with `in:`, plus keywords:
```
py tools/_search_esa.py 'in:"議事録/設計効率化/チーム内定例"'
py tools/_search_esa.py 'in:"設計効率化/三桜工業様" 蛇腹'
```
Read `bk/_esa_search.json` for `{number, name, category, updated_at}`.

## Common Mistakes

| Symptom | Fix |
|---------|-----|
| `Python was not found` | Use `py` (or `python3`), not `python`. |
| `ESA_ACCESS_TOKEN not set` | Run from repo root so `.env` is found. |
| Title/category in `fetch` stdout is mojibake (`�...`) | Windows console codepage garbles Japanese stdout. The **body file `bk/.esa_<番号>_body.md` is clean UTF-8** — read the title from there, or force UTF-8: `PYTHONUTF8=1 py tools/fetch_esa_post.py <番号>`. |
| Update "did nothing" visibly | `patch` sends body only; `-m` message + `updated_at` in the JSON confirm success. |
| Publish skipped the file | It already has `post_number` — use `patch` to update instead. |
| Category/title change didn't apply | `patch` doesn't move/rename; only body updates. |
| One-off `publish_esa_post_*.py` / `update_esa_post_*.py` scripts | Those are historical single-post scripts — prefer the four generic tools above. |

## Notes

- After publishing/patching, keep the local `docs/**.md` frontmatter (`post_number`/`url`) in sync — `publish` does this automatically; for `patch` the file is the source of truth.
- Generated files land in `bk/` (git-ignored scratch); clean up `bk/.esa_*_body.md` if not needed.
- The `.env` also holds `GIT_TOKEN` (unrelated to esa).
