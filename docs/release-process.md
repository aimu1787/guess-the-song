# 发版流程

这个项目零依赖、零构建、没有打包步骤 —— 「发一个版本」就是改两处版本号、写一节更新记录、生成两个文件、打一个 tag。全部步骤十分钟内能做完。

本文按 ADR-0027（`docs/adr/0027-version-and-changelog-source-of-truth.md`）写：那篇说「为什么这么定」，这篇说「照着做」。

## 一、发一个版本要做的事

```bash
# 1. 改版本号：两处（js/version.mjs 是唯一手写处，package.json 由测试断言相等）
#    js/version.mjs:  export const APP_VERSION = '0.1.0';  →  '0.1.1'
#    package.json:    "version": "0.1.0"                  →  "0.1.1"

# 2. 在 js/changelog.mjs 顶部加一节（旧的版本一节一个字都不动）
#    export const RELEASES = [ { version: '0.1.1', date: '2026-12-20', ... }, ... ];

# 3. 生成根目录的 CHANGELOG.md（生成物，别手改）
npm run changelog

# 4. 跑测试（里面有一条断言 CHANGELOG.md 与数据表逐字一致）
npm test

# 5. 生成本次的发版说明（写到 docs/releases/，那个目录不进仓库；同时打印到终端）
npm run release:notes            # 默认最新一版
npm run release:notes -- 0.1.1   # 指定版本
```

做完这几步，仓库里就有一个可以发出去的版本了。剩下几步是**人做**的（脚本也替不了人点 GitHub）：

```bash
# 1. 先把版本推上去。main 在远端受保护：不能直接推，只能走 PR。
git switch dev
git push origin dev
#    然后在 GitHub 上开 PR：base = main，compare = dev；等 CI（job `check`）绿了再合
#    （合入方式用 rebase 或 squash，不留 merge commit —— main 上开了线性历史）

# 2. 合进 main 之后再打 tag、推 tag
git fetch origin
git tag -a v0.1.1 -m "v0.1.1" <main 的那个提交>
git push origin v0.1.1

# 3. 在 GitHub 上建 release：标题 v0.1.1，正文用 docs/releases/v0.1.1.md 的内容
#    （那个文件正文直接从概述开始，没有版本号抬头与日期行 —— GitHub 页面自己显示那两样；
#      所以 `gh release create v0.1.1 --notes-file docs/releases/v0.1.1.md` 直接可用）
```

分支规矩：`dev` 是开发分支（日常改动都提交在这儿），`main` 是发布分支（受保护：任何人都不能直接推、不许 force push、不许删分支，包括管理员自己）。

## 二、版本号怎么写

`vMAJOR.MINOR.PATCH`：

| 位 | 什么时候动 | 例子 |
|---|---|---|
| PATCH | 修 bug、改进细节，功能没变 | `0.1.0` → `0.1.1` |
| MINOR | 加了新功能，旧用法不受影响 | `0.1.0` → `0.2.0` |
| MAJOR | 改了老用法（接口、存档格式、行为约定） | `0.1.0` → `1.0.0` |

现在还在 `0.x` —— `0.x` 里的版本号说明「接口还可能变」，别拿它当稳定契约用。

## 三、更新记录怎么写

数据表在 `js/changelog.mjs`，一节一个版本，**新版本加在上面，旧的永远不改**（就算加错了位置也不怕：`sortedReleases()` 会按版本号把新的排在前面）：

```js
export const RELEASES = [
  {
    version: '0.1.1',
    date: '2026-12-20',
    summary: '一句话说这一版有什么。',      // 概述：出现在 GitHub release 的第一行
    groups: [                              // 重点更新：按功能域分小节
      { id: 'modes', title: '模式', items: [
        { text: '单排模式现在能……' },
        { text: '拍卖模式能……', issue: 42 },   // issue 号可选：有就显示成 (#42) 并链过去
      ] },
    ],
    fixes: [ { text: '……' } ],             // 改进与修复：没有就不写这一项
    run: [ { text: 'node serve.mjs' } ],    // 怎么跑起来
    // contributors: ['别人'],              // 贡献者：只有别人才写；仓库主人自己不用写（这个仓库就是 aimu1787 的）
  },
  // ↓ 旧版本的一节在下面，一个字都别动
  { version: '0.1.0', ... },
];
```

几条规矩：

- **条目写「能做什么」，不写「改了什么」**。更新记录是给用的人看的，不是给 git 看的。
- **条目只写功能点，一行放得下**：不写实现细节、不写原理、不写流程（那是代码与 ADR 的事）；一条写长了就是混进细节了。
- **issue 号只写 GitHub issue 号**。这个项目的任务号是 `GTS-xx`，它不是 issue 号 —— 别把两者混着写。
- **贡献者空了就整节不显示**，别留一个空标题；仓库主人自己不用写进去（这个仓库就是 aimu1787 的）。
- 一次发版里**不要写还没做完的事**。

## 四、产物从哪儿来

| 产物 | 谁生成 | 进不进仓库 |
|---|---|---|
| `js/changelog.mjs` | 人写 | 进 |
| `CHANGELOG.md` | `npm run changelog` | 进（生成物，别手改） |
| `docs/releases/vX.Y.Z.md` | `npm run release:notes` | **不进**（`.gitignore` 里写着） |
| 页面上的更新记录弹层 | 浏览器直接读 `js/changelog.mjs` | 进 |
| GitHub release 正文 | 抄 `docs/releases/vX.Y.Z.md`（原样贴，正文里没有版本号抬头与日期行） | 不进 |

页面上的弹层与 `CHANGELOG.md` 是**同一份数据的两张脸** —— 改了 `js/changelog.mjs` 却忘了跑 `npm run changelog`，`npm test` 会红（`test/gts45-release.test.mjs`）。

## 五、发版前检查清单

- [ ] `js/version.mjs` 与 `package.json` 的版本号一致（`npm test` 会查）
- [ ] `js/changelog.mjs` 顶部加了这一版的一节，旧版本没被改动
- [ ] `npm run changelog` 跑过了，`CHANGELOG.md` 是新的
- [ ] `npm test` 全绿
- [ ] `npm run release:notes` 跑过了，`docs/releases/vX.Y.Z.md` 在（本地文件，不进仓库）
- [ ] tag 叫 `vX.Y.Z`（带 `v`），跟 `js/version.mjs` 里的版本号一致
- [ ] GitHub release 的标题是 `vX.Y.Z`，正文用 `docs/releases/vX.Y.Z.md` 的内容（原样贴，**别自己再补版本号与日期** —— GitHub 页面自己显示那两样）

## 六、发版之后

- **改错了怎么办**：改 `js/changelog.mjs` 里那一节 → 重新 `npm run changelog` → 重新 `npm run release:notes` → 重新发 release。**旧版本那一节别动**（动了就是篡改历史）；改的是当前这一版，改完重发就是。
- **远端推不动**：这台机器没配 GitHub 的 SSH key（`git push` 会报 `Permission denied (publickey)`）。改用 HTTPS 的 remote 或先登记公钥。
- **GitHub 仓库的 description**（页面右上角那段话）用 `gh api -X PATCH repos/aimu1787/guess-the-song -f description='…'` 改 —— 它是仓库的属性，不在版本库里。
