// ADR-0046：ffmpeg 是硬依赖 —— 没有「没装 ffmpeg 就放整首」这条降级路。
//
// 这一篇钉三件事：
//   ① 服务端探不到 ffmpeg ⇒ **起不来**（`assertFfmpeg()` 抛错；`serve.mjs` 打印中文错误并 exit 1）；
//   ② 「这一首切不出来」不再回落整首 —— 房间页只有「片段」这一条路；
//   ③ 客户端不再上报副歌起点与歌长 ⇒ `/chorus` 与 `/duration` 两个动作没了（动作表 22 → 20）。
//
// 缝：`server/clip.mjs` 的 `assertFfmpeg()`、`serve.mjs` 的启动、房间门面的 `handle`。
// 替身：不存在的 ffmpeg 路径、假 WebDAV、假 HTTP 收发。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// FFMPEG_PATH 必须在 import `server/clip.mjs` **之前**设好：
// 那边的配置只读一次（`server/clip.mjs` 的 config() 会缓存）。
const MISSING_FFMPEG = join(dirname(fileURLToPath(import.meta.url)), 'no-such-ffmpeg-binary');
process.env.FFMPEG_PATH = MISSING_FFMPEG;

const { assertFfmpeg } = await import('../server/clip.mjs');
const { createRoomStore } = await import('../js/room.mjs');

describe('ffmpeg 是硬依赖（ADR-0046）', () => {
  test('探不到 ffmpeg：抛错，且错误里说清「没有放整首那条降级」', () => {
    assert.throws(
      () => assertFfmpeg(),
      (e) => {
        assert.match(e.message, /没有可用的 ffmpeg/, '要说清是 ffmpeg 的问题');
        assert.match(e.message, /硬依赖/, '要说清这是硬依赖');
        assert.match(e.message, /不提供「放整首」的降级/, '要说清没有整首那条路');
        assert.ok(e.message.includes(MISSING_FFMPEG), '错误里要带上它探的那个路径');
        return true;
      },
    );
  });

  test('服务起不来：node serve.mjs 探不到 ffmpeg ⇒ 中文错误 + exit 1', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const r = spawnSync(process.execPath, ['serve.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, FFMPEG_PATH: MISSING_FFMPEG, DB_PATH: join(root, 'data', 'test-startup.db'), PORT: '0' },
      timeout: 20000,
    });
    assert.equal(r.status, 1, `应该 exit 1，实际 ${r.status}：${r.stderr}`);
    assert.match(r.stderr, /\[启动失败\]/, '要有一行中文的启动失败');
    assert.match(r.stderr, /没有可用的 ffmpeg/, '要说清是 ffmpeg 缺了');
  });
});

describe('客户端不再上报副歌起点与歌长（ADR-0046）', () => {
  const fakeDav = () => ({
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration: 200, order: 'artist' }),
  });

  const mkRes = () => {
    const out = { status: 0, body: null };
    out.writeHead = (code) => { out.status = code; };
    out.end = (text) => { out.body = text ? JSON.parse(text) : null; };
    return out;
  };

  const call = async (store, method, path, body, pid = '') => {
    const res = mkRes();
    const headers = {};
    if (pid) {
      headers['x-player-id'] = pid;
      const roomId = (/\/api\/room\/([^/]+)/).exec(path)?.[1];
      const seat = roomId && store.rooms.get(roomId)?.players.get(pid);
      if (seat?.secret) headers['x-player-secret'] = seat.secret;
    }
    await store.handle({ method, headers }, res, new URL(`http://test${path}`), body);
    return res;
  };

  test('`chorus` 与 `duration` 这两个动作没了：发过去是 404「没有这个操作」', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 3, totalSongs: 2 });
    assert.equal(created.status, 200, '建房应该成功');
    const roomId = created.body.roomId;
    const pid = created.body.pid;

    for (const action of ['chorus', 'duration']) {
      const res = await call(store, 'POST', `/api/room/${roomId}/${action}`, { at: 60, duration: 200 }, pid);
      assert.equal(res.status, 404, `${action} 应该没了（ADR-0046）`);
      assert.equal(res.body.error, '没有这个操作');
    }

    // 房间状态里也没有「副歌起点」这个字段了（客户端不再报 ⇒ 没人写）。
    const snap = await call(store, 'GET', `/api/room/${roomId}/state`, null, pid);
    assert.equal(snap.status, 200);
    assert.equal(snap.body.chorusAt, undefined, '快照里不该再有 chorusAt');
  });
});
