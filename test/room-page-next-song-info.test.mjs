// ADR-0036：换下一首的倒计时里，把下一首的「排期」报给服务端
//（歌长 /duration + 副歌起点 /chorus，都带歌号）⇒ 服务端定下下一首的段起点
// ⇒ 客户端才有窗口去取下一首的第一段 ⇒ 换歌那一刻直接出声（不必现取）。
//
// 缝：页面运行时的公开接口 —— createSongRuntime() 的 syncPlayback(快照, 上一份快照)。
// 观察的是「这个页面做了什么」：报了什么、取了哪个地址。不碰 song.mjs 内部状态。
//
// 替身：document、fetch、播放器、els。替的是浏览器环境，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 30));

// 造一个页面运行时（替身：fetch、播放器、els；api 的调用记进 log）
// log.timeline：把所有请求按**发出去的先后**记成一条线（GET 与 POST 混在一起）
// ⇒ 可以直接验用户要的那个顺序（「先取字节、再报加载好」这类）。
function makeRt(log, { clip = true, planTotal = 200, cover = false } = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    log.timeline.push({ kind: 'get', url: u });
    if (u.includes('&info=1')) {
      return { ok: true, json: async () => ({ clip, total: planTotal, chorusAt: 100 }) };
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  const player = {
    clip: { t: 0, d: 3 },
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => {
      log.songs.push(opts && opts.clip ? { clip: opts.clip } : { whole: true });
      player.clip = opts && opts.clip ? opts.clip : null;
    },
    playSegmentAt: (start, len) => { log.plays.push({ start, len }); },
    stopPlayback() {},
    // 有封面这一说时，页面会调它（换歌 ⇒ 封面刚挂上 ⇒ 下一首的请求晚一拍）
    setCover: cover ? (url) => { log.covers.push(url); } : undefined,
    rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
    rememberWholeBytes: () => true,
  };

  return createSongRuntime({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => log.state || null,
      api: async (path, body) => { log.api.push({ path, body }); log.timeline.push({ kind: 'post', path, body }); },
      setStatus: (t) => { log.status.push(String(t)); },
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: (text, opts) => { log.toasts.push({ text, tone: opts && opts.tone }); } },
      playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: [],
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });
}

// 副歌阶段（= 换下一首的倒计时）的一局。
//   nextSongAt：服务端定下的换歌时刻（0 = 还没人点「进入下一首」）
//   nextSongStartAt：服务端定下的下一首的段起点（0 = 还没定 ⇒ 客户端取不了段字节）
//   snapshots：喂几份快照（每 400ms 一份）
//   planTotal：问回来的整首长度（0 = 服务端还没量出来）
async function runChorus({
  nextSongAt = 1, nextSongStartAt = 0, snapshots = 1, planTotal = 200, clip = true,
} = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [], timeline: [], covers: [], state: null };
  const rt = makeRt(log, { clip, planTotal });

  const now = Date.now();
  const s = {
    phase: 'chorus', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
    startAt: 44, nextStartAt: null,
    nextSongId: 's2', nextSongAt: nextSongAt ? now + 3000 : 0,
    nextSongStartAt, nextSongNextStartAt: 0, nextSongDuration: planTotal,
  };
  let prev = null;
  for (let i = 0; i < snapshots; i++) {
    log.state = s;
    rt.syncPlayback(s, prev);
    prev = s;
    await settle();
  }
  return { log, rt };
}

// 线上真实的一串快照（ADR-0036 的口径）：
//   ① 揭底（还没人点「进入下一首」）：客户端报下一首的歌长 ⇒ 服务端据此定它的段起点
//   ② 揭底还在继续（服务端把起点发下来了）：客户端取下一首的两段 ⇒ 字节到手 ⇒ 报一声「加载好」
//   ③ 换歌倒计时里（nextSongAt ≠ 0）：再确认一次「准备好了」，然后报副歌起点
async function runRevealThenCountdown({
  nextSongStartAt = 155, nextSongNextStartAt = 77, planTotal = 200,
} = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [], timeline: [], covers: [], state: null };
  const rt = makeRt(log, { planTotal });

  const now = Date.now();
  const base = {
    phase: 'chorus', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
    startAt: 44, nextStartAt: null,
    nextSongId: 's2', nextSongDuration: planTotal,
  };

  const reveal1 = { ...base, nextSongAt: 0, nextSongStartAt: 0, nextSongNextStartAt: 0, nextSongThirdStartAt: 0 };
  log.state = reveal1;
  rt.syncPlayback(reveal1, null);
  await settle();

  const reveal2 = { ...base, nextSongAt: 0, nextSongStartAt, nextSongNextStartAt, nextSongThirdStartAt: 33 };
  log.state = reveal2;
  rt.syncPlayback(reveal2, reveal1);
  await settle();

  const countdown = { ...base, nextSongAt: now + 3000, nextSongStartAt, nextSongNextStartAt, nextSongThirdStartAt: 33 };
  log.state = countdown;
  rt.syncPlayback(countdown, reveal2);
  await settle();

  return { log, rt };
}

// ADR-0036（歌长揭底后就报）+ ADR-0040（副歌起点不报）：
// 下一首的「排期」里**只剩歌长** —— 服务端靠它定下一首的段起点。
describe('ADR-0036 + ADR-0040 · 下一首的排期：歌长揭底后报，副歌起点不报', () => {
  test('下一首的歌长报给服务端（带歌号）—— 服务端靠它定下一首的段起点', async () => {
    const { log } = await runChorus();

    assert.ok(
      log.api.some((c) => c.path.endsWith('/duration') && c.body && c.body.song === 's2' && c.body.duration === 200),
      `下一首的歌长该带歌号报给服务端，实际：${JSON.stringify(log.api)}`,
    );
  });

  test('切片模式：下一首的副歌起点不报（服务端自己算得出 —— ADR-0040）', async () => {
    // ?info=1 回的 chorusAt 就是服务端自己分析出来的（server/clip.mjs，缓存在 clip 目录里）
    // ⇒ 客户端再报一遍，是把同一个数在房间里传一趟（实测还晚了 8 秒）。
    const { log } = await runChorus();

    assert.equal(
      log.api.filter((c) => c.path.endsWith('/chorus')).length,
      0,
      `切片模式下不该报副歌起点，实际：${JSON.stringify(log.api)}`,
    );
  });

  test('还没人点「进入下一首」（nextSongAt = 0）：歌长照报，副歌起点不报', async () => {
    const { log } = await runChorus({ nextSongAt: 0 });

    // 歌长在**揭底之后**就报（不等倒计时）：服务端靠它定下一首的**段起点**
    // ⇒ 客户端才有窗口去取下一首的第一段 ⇒ 换歌那一刻直接出声。
    // 早报不会白报：下一首是**这一首开始时就定好的**（`js/room/songs.mjs` 的 prepareNextSong
    // 只定一次，换歌那一刻不重抽）⇒ 现在报的就是马上要播的那一首。
    assert.ok(
      log.api.some((c) => c.path.endsWith('/duration') && c.body && c.body.song === 's2' && c.body.duration === 200),
      `下一首的歌长该在揭底后就报，实际：${JSON.stringify(log.api)}`,
    );
    // 副歌起点**不由客户端报**（ADR-0040）：服务端自己分析得出（?info=1 回的 chorusAt）
    assert.ok(
      !log.api.some((c) => c.path.endsWith('/chorus')),
      `客户端不该报副歌起点，实际：${JSON.stringify(log.api)}`,
    );
  });

  test('同一首只报一次（快照每 400ms 来一份，也不重发）', async () => {
    const { log } = await runChorus({ snapshots: 3 });

    const dur = log.api.filter((c) => c.path.endsWith('/duration') && c.body && c.body.song === 's2');
    const chorus = log.api.filter((c) => c.path.endsWith('/chorus'));
    assert.equal(dur.length, 1, `歌长只该报一次，实际报了 ${dur.length} 次`);
    assert.equal(chorus.length, 0, `客户端不报副歌起点，实际报了 ${chorus.length} 次`);
  });

  test('问不到信息（?info=1 失败）就不报（别拿猜的值去污染服务端）', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
    globalThis.fetch = async (url) => {
      const u = String(url);
      log.fetches.push(u);
      if (u.includes('&info=1')) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
    };
    const rt = createSongRuntime({
      mode: 'solo',
      els: mkEls(),
      hooks: {
        getPlayer: () => ({
          clip: { t: 0, d: 3 }, song: { total: 200 },
          clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
          setExternalSong: async () => {}, playSegmentAt: () => {}, stopPlayback() {},
          rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
          hasClipBytes: () => false,
        }),
        getRoomId: () => 'r1', getState: () => ({}),
        api: async (path, body) => { log.api.push({ path, body }); },
        setStatus: () => {}, waitCanPlay: async () => true, getChorus: () => null,
        toast: { showToast: () => {} },
        playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
        isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
        guessPhases: ['starting', 'guessing'], preloadPhases: ['starting'], clearPhases: [],
        serverSkew: () => 0, startAtMs: () => 0, segmentAtMs: () => 0,
      },
    });
    const now = Date.now();
    rt.syncPlayback({
      phase: 'chorus', songId: 's1', id: 'r1', dur: 3, soloDur: 3, songDuration: 200,
      serverNow: now, segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
      startAt: 44, nextStartAt: null,
      nextSongId: 's2', nextSongAt: now + 3000,
      nextSongStartAt: 0, nextSongNextStartAt: 0, nextSongDuration: 0,
    }, null);
    await settle();

    const forNext = log.api.filter((c) => (c.path.endsWith('/duration') || c.path.endsWith('/chorus')) && c.body && c.body.song === 's2');
    assert.equal(forNext.length, 0, `问不到信息就不该报，实际：${JSON.stringify(log.api)}`);
  });

  test('服务端定了下一首的段起点之后：下一首的第一段在倒计时里就取回来', async () => {
    const { log } = await runChorus({ nextSongStartAt: 155 });

    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=155&d=3')),
      `下一首的第一段该在倒计时里取回来，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.kept.some((k) => k.url.includes('song=s2') && k.url.includes('t=155&d=3')),
      `下一首第一段的字节该留在手里（换歌那一刻直接喂播放器），实际留下的：${JSON.stringify(log.kept.map((k) => k.url))}`,
    );
  });

  test('段起点还没定：先不取段字节（ADR-0001：起点是服务端的唯一定义者）', async () => {
    const { log } = await runChorus({ nextSongStartAt: 0 });

    assert.ok(
      !log.fetches.some((u) => u.includes('song=s2') && u.includes('d=3')),
      `段起点还没定就不该取段字节，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 但歌长照报（报上去，服务端就能定起点）⇒ 这一份快照的「报」是取段的前提
    assert.ok(
      log.api.some((c) => c.path.endsWith('/duration') && c.body && c.body.song === 's2'),
      `歌长照报（它就是让服务端定起点的那个数），实际：${JSON.stringify(log.api)}`,
    );
  });

  test('片段模式：「下一首加载好」等段字节真到手才报（拿到信息不算）', async () => {
    const { log } = await runChorus({ nextSongStartAt: 155 });

    // 段字节取回来了 ⇒ 这一刻才报「下一首加载好」
    assert.ok(
      log.api.some((c) => c.path.endsWith('/loaded') && c.body && c.body.song === 's2'),
      `下一首的段字节到手了就该报「加载好」，实际：${JSON.stringify(log.api)}`,
    );
    // 而且它得排在取字节**之后**（顺序就是用户要的那个：先问、再报歌长、再取字节、最后「加载好」）
    // ⇒ 用 timeline 比（它把 GET 与 POST 按发出去的先后混在一条线上）
    const loadedAt = log.timeline.findIndex((e) => e.kind === 'post' && e.path.endsWith('/loaded') && e.body && e.body.song === 's2');
    const firstAudio = log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('song=s2') && e.url.includes('t=155'));
    assert.ok(loadedAt >= 0 && firstAudio >= 0 && loadedAt > firstAudio,
      `「加载好」该在段字节取回之后报（先报、再取、最后加载好），实际：${JSON.stringify({ loadedAt, firstAudio, timeline: log.timeline })}`);
  });
});

describe('ADR-0036 · 下一首的请求顺序（用户要的那条线）', () => {
  // 揭底那一拍的第一件事是封面：它得**先出去**
  // （浏览器把 `<img>` 的取图排在同一个 tick 里的 fetch **后面** —— 实测：
  //  同一拍里先设 img.src 再 fetch ⇒ 服务器先收到 fetch；隔一个宏任务 ⇒ 封面先到
  //  ⇒ 下一首的请求晚一个宏任务，封面才排在最前面）
  test('封面刚挂上：下一首的请求晚一个宏任务（封面先出去）', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [], timeline: [], covers: [], state: null };
    const rt = makeRt(log, { planTotal: 200, cover: true });
    const now = Date.now();
    const reveal = {
      phase: 'chorus', songId: 's1', id: 'r1',
      song: { title: '歌名', artist: '歌手', album: '', year: 0 },
      dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
      segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
      startAt: 44, nextStartAt: null,
      nextSongId: 's2', nextSongAt: 0,
      nextSongStartAt: 0, nextSongNextStartAt: 0, nextSongDuration: 200,
    };
    log.state = reveal;
    rt.syncPlayback(reveal, null);

    assert.deepEqual(log.covers, ['/api/room/r1/cover?song=s1'], `封面该挂上去，实际：${JSON.stringify(log.covers)}`);
    assert.equal(log.fetches.length, 0, `封面刚挂上时不该同拍就发下一首的请求（那会让封面晚到），实际：${JSON.stringify(log.fetches)}`);

    await settle();
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('info=1')),
      `晚一拍之后就该问下一首的信息，实际：${JSON.stringify(log.fetches)}`,
    );
  });

  // 揭底之后：① 问下一首的信息 → ② 报歌长 → ③ 取第一段 → ④ 报「加载好」→ ⑤ 取第二段
  test('揭底之后：歌长 → 第一段 → 「加载好」→ 第二段', async () => {
    const { log } = await runRevealThenCountdown();

    const at = {
      info: log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('song=s2') && e.url.includes('info=1')),
      duration: log.timeline.findIndex((e) => e.kind === 'post' && e.path.endsWith('/duration')),
      seg1: log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('t=155&d=3')),
      loaded: log.timeline.findIndex((e) => e.kind === 'post' && e.path.endsWith('/loaded')),
      seg2: log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('t=77&d=3')),
    };
    const tl = JSON.stringify(log.timeline);
    assert.ok(at.info >= 0 && at.duration >= 0 && at.seg1 >= 0 && at.loaded >= 0 && at.seg2 >= 0,
      `这几个请求都该有，实际：${tl}`);
    assert.ok(at.info < at.duration, `先问信息再报歌长，实际：${tl}`);
    assert.ok(at.duration < at.seg1, `歌长先报（服务端据此定起点），再取第一段，实际：${tl}`);
    assert.ok(at.seg1 < at.loaded, `第一段字节到手才报「加载好」，实际：${tl}`);
    assert.ok(at.loaded < at.seg2, `第二段排在「加载好」之后（它 20 秒后才用得上），实际：${tl}`);
  });

  // 服务端**已经**知道下一首的段起点时（上一轮就定好的）：歌长仍要排在第一段之前
  // （用户要的那条线：?info=1 → /duration → 第 1 段 → 已加载 → 第 2 段 → …）
  test('服务端已经知道段起点：歌长仍然排在第一段之前', async () => {
    const { log } = await runChorus({ nextSongStartAt: 155 });

    const info = log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('song=s2') && e.url.includes('info=1'));
    const duration = log.timeline.findIndex((e) => e.kind === 'post' && e.path.endsWith('/duration'));
    const seg1 = log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes('t=155&d=3'));
    const tl = JSON.stringify(log.timeline);
    assert.ok(info >= 0 && duration >= 0 && seg1 >= 0, `这几个请求都该有，实际：${tl}`);
    assert.ok(info < duration, `先问信息再报歌长，实际：${tl}`);
    assert.ok(duration < seg1, `歌长要先报（服务端据此定起点），再取第一段，实际：${tl}`);
  });

  // 换歌倒计时里：**什么也不报**
  //   「准备好了」只有流水线那四声（ADR-0039），副歌起点不由客户端报（ADR-0040）
  //   ⇒ 倒计时里没有任何 POST（服务端数完倒计时看的就是流水线里 seg1 那一声）
  test('换歌倒计时里：什么也不报（副歌起点不报，也没有多出来的「准备好了」）', async () => {
    const { log } = await runRevealThenCountdown();

    const posts = log.timeline.filter((e) => e.kind === 'post');
    // 流水线那四声：一块一声，带 part
    const parts = posts.filter((e) => e.path.endsWith('/loaded')).map((e) => e.body && e.body.part);
    assert.deepEqual(parts, ['seg1', 'seg2', 'seg3', 'chorus'], `流水线该报四声，实际：${JSON.stringify(posts)}`);
    // 副歌起点不由客户端报
    assert.deepEqual(posts.filter((e) => e.path.endsWith('/chorus')), [], `客户端不该报副歌起点，实际：${JSON.stringify(posts)}`);
    // 「准备好了」不多报：seg1 只有流水线那一声
    assert.equal(parts.filter((p) => p === 'seg1').length, 1, `第 1 段只该有流水线那一声，实际：${JSON.stringify(posts)}`);
  });

  // ADR-0039：揭底之后，下一首的四块资源按同一条顺序取，每取完一块报一声「加载好」
  test('揭底之后：第 1 段 → 第 2 段 → 第 3 段 → 副歌，每取完一块报一声「加载好」（带 part）', async () => {
    const { log } = await runRevealThenCountdown();

    // 取的顺序（服务端定的起点：155 / 77 / 33，副歌窗口 99）
    const at = (frag) => log.timeline.findIndex((e) => e.kind === 'get' && e.url.includes(frag));
    const seg1 = at('song=s2&t=155&d=3');
    const seg2 = at('song=s2&t=77&d=3');
    const seg3 = at('song=s2&t=33&d=3');
    const chorus = at('song=s2&t=99&d=46');
    const tl = JSON.stringify(log.timeline);
    assert.ok(seg1 >= 0 && seg2 >= 0 && seg3 >= 0 && chorus >= 0, `四块都该取，实际：${tl}`);
    assert.ok(seg1 < seg2 && seg2 < seg3 && seg3 < chorus, `顺序该是「第 1 段 → 第 2 段 → 第 3 段 → 副歌」，实际：${tl}`);

    // 每取完一块报一声「加载好」（带 part）
    const parts = log.timeline
      .filter((e) => e.kind === 'post' && e.path.endsWith('/loaded'))
      .map((e) => e.body && e.body.part);
    assert.deepEqual(
      parts.filter((p) => p !== 'seg1'),
      ['seg2', 'seg3', 'chorus'],
      `第 2 段 / 第 3 段 / 副歌各该报一声「加载好」，实际：${JSON.stringify(parts)}`,
    );
    // 而且每一声都排在它那块字节到手**之后**
    const loaded2 = log.timeline.findIndex((e) => e.kind === 'post' && e.path.endsWith('/loaded') && e.body && e.body.part === 'seg2');
    assert.ok(loaded2 > seg2, `「加载好」该在字节到手之后报，实际：${tl}`);
  });

  test('字节还没到手：不许说「准备好了」（说了服务端就换过去，而这一页是哑的）', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [], timeline: [] };
    const rt = makeRt(log, { planTotal: 200 });
    const now = Date.now();
    // 倒计时里，但服务端还没定下一首的段起点 ⇒ 客户端取不到字节 ⇒ 不能说「准备好了」
    rt.syncPlayback({
      phase: 'chorus', songId: 's1', id: 'r1', dur: 3, soloDur: 3, songDuration: 200,
      serverNow: now, segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
      startAt: 44, nextStartAt: null,
      nextSongId: 's2', nextSongAt: now + 3000,
      nextSongStartAt: 0, nextSongNextStartAt: 0, nextSongDuration: 200,
    }, null);
    await settle();

    assert.ok(
      !log.api.some((c) => c.path.endsWith('/loaded')),
      `字节还没到手就不该说「准备好了」，实际：${JSON.stringify(log.api)}`,
    );
    // 歌长照报（它不依赖字节 ⇒ 不能被「准备好了」拖住）
    assert.ok(
      log.api.some((c) => c.path.endsWith('/duration') && c.body && c.body.song === 's2'),
      `歌长照报，实际：${JSON.stringify(log.api)}`,
    );
  });
});
