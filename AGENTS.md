# AGENTS.md

给在这个仓库里干活的 agent（和它们背后的工具）看的说明。

## 这个项目是什么

「歌er特熟」（Guess the Song）：随手抽一首歌，按起点与时长听它的某一段——精确到秒起播，到点自己停。
一个自己用的单页网页，同时也是一台机器跑服务、局域网内几个人进房间猜歌的对战工具。

产品需求、术语叫法与各模块的边界，权威来源是仓库里的 spec 图与词表：

- `goal-and-requirements.md`（`guess-the-song-goal`）——产品是什么、三种模式、硬需求与非目标
- `GLOSSARY.md`——**术语叫法**（三种模式、段与片段、预取 / 预载 / 预热……），写文档与代码都用这里的词
- `docs/adr/`——已经定下、改起来很贵的决策及其理由
- `server/SPEC.md`（`guess-the-song-server`）——HTTP / WebDAV / 音频切片服务端
- `js/room/SPEC.md`（`guess-the-song-room`）——房间状态机、计分、落盘恢复
- `js/room-page/SPEC.md`（`guess-the-song-room-page`）——三个页面与共享播放器

改行为之前先读对应那份 SPEC；`不变量` 小节是不许悄悄破坏的。

## 跑起来

```bash
node serve.mjs          # 默认 127.0.0.1:8765，DB_PATH 决定 SQLite 落在哪
PORT=8765 HOST=127.0.0.1 DB_PATH=./data/app.db node serve.mjs
```

零依赖，Node ≥22，没有构建步骤。测试用 Node 自带的 `node --test`（`test/`，`npm test`），不需要浏览器、不需要真实曲库。

## 代码约定

- 顶层不产生副作用；所有副作用发生在显式调用的函数里。
- 关键常量、边界条件写明**为什么**是那个值，不是复述代码。
- 注释用中文，和被注释的代码同一段落里说清楚。
- 决策编号（G1–G6 / P1–P7 / BL-61 等）是 SPEC 与代码之间的引用锚点，改动时保持一致。

## Agent skills

### Issue tracker

Issues live as GitHub issues in `aimu1787/guess-the-song`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five triage roles plus `bug`/`enhancement` and `P0`/`P1`/`P2`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context repo; the domain vocabulary lives in the spec graph. See `docs/agents/domain.md`.

## 分支与推送

- `dev` 是开发分支：日常改动提交在这里，推 `dev`。
- `main` 是发布分支，**远端受保护**：只能靠 PR 合入；任何人（包括管理员）都不能直接推、不许 force push、不许删分支；合入用 rebase 或 squash（不开 merge commit），且必须 CI（job `check`）绿。
- 提交**正常提交**即可：不要把分支压平成一条，也不要 force push 远端。
- 完整发版步骤见 `docs/release-process.md`。
