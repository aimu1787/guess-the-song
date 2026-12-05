# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

This repo keeps its domain knowledge in the **spec graph**, plus a **glossary** and an
**ADR folder** for terms and decisions that the specs only touch in passing. Read the spec
that covers the area you are about to work in, and read the glossary for the words:

- **`GLOSSARY.md`** — the repo's fixed vocabulary: the three modes, 段 vs 片段,
  预取 / 预载 / 预热, and the rest. **When a term appears here, that definition wins.**
- **`goal-and-requirements.md`** (spec id `guess-the-song-goal`) — what the product is, the
  three modes, the hard requirements and the non-goals.
- **`server/SPEC.md`** (`guess-the-song-server`) — the HTTP/WebDAV/audio server.
- **`js/room/SPEC.md`** (`guess-the-song-room`) — room state machine, scoring, persistence.
- **`js/room-page/SPEC.md`** (`guess-the-song-room-page`) — the three pages and the shared player.
- **`docs/adr/`** — decisions that are expensive to reverse, each with the reason it was
  made and the options that were rejected. Read the ones covering the area you touch
  before you change it.

## File structure

Single-context repo:

```
/
├── GLOSSARY.md                  ← the fixed vocabulary
├── goal-and-requirements.md     ← goal & requirements spec
├── server/SPEC.md               ← module spec
├── js/room/SPEC.md              ← module spec
├── js/room-page/SPEC.md         ← module spec
├── test/                        ← unit tests (node --test, no browser, no real library)
├── docs/
│   ├── adr/                     ← decisions that are expensive to reverse
│   ├── agents/                  ← this file and its siblings
│   └── deployment.md
└── ...
```

The spec graph is navigable with the spec tools (`spec_search`, `spec_grep`, `spec_get`,
`spec_graph`); the three module specs hang off `guess-the-song-goal` as their parent.

## Use the spec's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a
hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to
synonyms it explicitly avoids.

The terms the repo fixes, and the mistakes they exist to prevent:

| Term | Means | Not to be confused with |
| ---- | ----- | ----------------------- |
| 单机模式 (`index.html`) | playing alone on one machine | 单排模式 |
| 单排模式 (`solo.html`) | one room, everyone guesses together, no teams | 单机模式 — it used to be called 单人, which reads as "one person" |
| 拍卖模式 (`bid.html`) | two fixed teams (red / blue) bidding for songs | |
| 在线模式 | 单排模式 + 拍卖模式 | |
| 副歌 | the segment the app highlights as the best part of a song | |
| 片段 | an arbitrary excerpt from an arbitrary start point | 段 |
| 段 | a time slice of one 单排 round (60s a round, 3 segments) | 片段 |
| 预取 | fetching bytes into the browser cache ahead of time | 预载、预热 |

This table is a summary of `GLOSSARY.md`; where the two disagree, `GLOSSARY.md` wins.

The guess-verdict rules in `goal-and-requirements.md` (硬需求 #3) and `js/room/SPEC.md`
(猜歌判定) are one shared rule, not two copies: a verdict must not be looser in one place
than the other.

If the concept you need isn't in `GLOSSARY.md` or the specs yet, that's a signal: either
you're inventing language the project doesn't use (reconsider) or there's a real gap (note it
for `/domain-modeling`).

## Flag conflicts

If your output contradicts a decision already recorded in a spec or an ADR, surface it
explicitly rather than silently overriding:

> _Contradicts `js/room/SPEC.md` 不变量 (single source of truth for room state), but worth
> reopening because…_

A decision in `docs/adr/` outranks a spec paragraph written before it; if you have to
change one, write a new ADR instead of editing the old one in place.
