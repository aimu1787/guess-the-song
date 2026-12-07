// ADR-0048：文件名不是 UTF-8 的条目（曲库里 GBK / Big5 上传的老文件）要能放出来。
//
// 缝：DAV 代理面 —— davListFiles() 列出来的东西，与 davRead() 真正请求的路径。
// 替身：一个只会回 PROPFIND / 只在**正确的路径**上回 200 的假 NAS。
//
// 线上真实事故（房间 cee89ebd、歌号 c869196129cd3a0e）：
//   曲库 264 首，其中一首 PROPFIND 列得出来、GET 永远 404 ⇒ 那首 45 秒静音，
//   三个段起点全被定成 0:00（没有时长），换歌门硬等 8 秒超时。
//   根因：href 里的字节不是 UTF-8 ⇒ decodeURIComponent 抛错 ⇒ rel 保留了 %C4%E3 ⇒
//   encodeRel 把 % 再编成 %25 ⇒ 请求路径变成 %25C4%25E3 ⇒ 必然 404。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { davListFiles, davRead, davPathOf, displayRel, isRawRel, unescapeXml } from '../server/dav-proxy.mjs';

// 「你好」的 GBK 字节 —— 一个不是 UTF-8 的文件名
const GBK_HREF = '/music/%C4%E3%BA%C3.mp3';
const UTF8_HREF = '/music/%E4%BD%A0%E5%A5%BD.mp3';

const SESS = { base: 'http://nas.local/music/', user: 'u', pass: 'p' };

function stubNas({ statusFor }) {
  const calls = [];
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>${GBK_HREF}</D:href><D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop></D:propstat></D:response>
  <D:response><D:href>${UTF8_HREF}</D:href><D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop></D:propstat></D:response>
</D:multistatus>`;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url: String(url), method });
    if (method === 'PROPFIND') return new Response(xml, { status: 207 });
    const status = statusFor(String(url));
    if (status !== 200) return new Response('Not Found', { status });
    return new Response(Buffer.from([0x49, 0x44, 0x33]), { status: 200, headers: { 'content-length': '3' } });
  };
  return calls;
}

afterEach(() => { delete globalThis.fetch; });

describe('ADR-0048 · 非 UTF-8 文件名', () => {
  test('列得出来的条目，读的时候用的是它自己的路径（不是双重编码的那个）', async () => {
    // 假 NAS 只认**原始**的 GBK 路径；%25C4… 一律 404 —— 正是线上那台的行为
    const calls = stubNas({ statusFor: (u) => (u === `http://nas.local/music/%C4%E3%BA%C3.mp3` ? 200 : 404) });

    const files = await davListFiles(SESS);
    assert.equal(files.length, 2, `两首都该列出来，实际：${JSON.stringify(files)}`);

    const gbkRel = files.find((f) => f.includes('%C4%E3'));
    assert.ok(gbkRel, `非 UTF-8 的那一首该在曲库里，实际：${JSON.stringify(files)}`);
    assert.ok(isRawRel(gbkRel), '它该被记成「请求路径就是原始那一段」');
    assert.equal(davPathOf(gbkRel), '%C4%E3%BA%C3.mp3', '请求路径不许再编码一次');
    assert.equal(davPathOf('你好.mp3'), '%E4%BD%A0%E5%A5%BD.mp3', 'UTF-8 的照常（解码后的名字再编码）');

    // 真的去读一次：假 NAS 只有原始路径能读 ⇒ 读得到就说明路径拼对了
    const buf = await davRead(SESS, gbkRel, 'bytes=0-262143');
    assert.equal(buf.length, 3, '这一首该读得出来（线上事故里它永远 404）');
    assert.ok(
      calls.some((c) => c.url === 'http://nas.local/music/%C4%E3%BA%C3.mp3'),
      `请求路径不对：${JSON.stringify(calls.map((c) => c.url))}`,
    );
  });

  test('歌名用 GBK 解出来（只影响显示，不影响请求）', () => {
    assert.equal(displayRel('%C4%E3%BA%C3.mp3'), '你好.mp3');
    assert.equal(displayRel('一首歌.mp3'), '一首歌.mp3', '正常文件名原样返回');
  });
});

// 线上第二例：`梦醒时分 - 伍佰 & China Blue.mp3` —— 名字里的 `&` 在 PROPFIND 的 XML 里是 `&amp;`。
// 不把实体解回字符，rel 就成了 `伍佰 &amp; China Blue` ⇒ 请求路径 `%26amp%3B` ⇒ 永远 404。
const AMP_REAL = '/music/梦醒时分 - 伍佰 & China Blue.mp3';
const AMP_XML = '/music/梦醒时分 - 伍佰 &amp; China Blue.mp3';

describe('ADR-0048 · 名字里的 & 是 XML 实体', () => {
  test('列出来的 rel 是字符本身，请求路径也只编码一次', async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response><D:href>${AMP_XML}</D:href><D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop></D:propstat></D:response>
  <D:response><D:href>/music/a&#38;b.mp3</D:href><D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop></D:propstat></D:response>
</D:multistatus>`;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      calls.push({ url: String(url), method });
      if (method === 'PROPFIND') return new Response(xml, { status: 207 });
      // 真 NAS：路径解码之后是那个文件才认得出来（解码后还带着字面 `amp;` 就 404，正是线上那样）
      const ok = decodeURIComponent(new URL(String(url)).pathname) === AMP_REAL;
      return ok ? new Response(Buffer.from([0x49, 0x44, 0x33]), { status: 200 }) : new Response('Not Found', { status: 404 });
    };

    const files = await davListFiles(SESS);
    assert.deepEqual(files, [
      '梦醒时分 - 伍佰 & China Blue.mp3',
      'a&b.mp3',
    ], `rel 里该是字符本身（不是 &amp; / &#38;），实际：${JSON.stringify(files)}`);
    assert.equal(davPathOf(files[0]), '%E6%A2%A6%E9%86%92%E6%97%B6%E5%88%86%20-%20%E4%BC%8D%E4%BD%B0%20%26%20China%20Blue.mp3');

    const buf = await davRead(SESS, files[0], 'bytes=0-262143');
    assert.equal(buf.length, 3, '这一首该读得出来（线上事故里它永远 404）');
    assert.ok(!calls.some((c) => c.url.includes('amp%3B') || c.url.includes('amp;')), `路径里不许留字面 amp;：${JSON.stringify(calls.map((c) => c.url))}`);
  });

  test('实体只解一层：文件名里本来就写着 &amp; 的不被吃掉', () => {
    assert.equal(unescapeXml('a&amp;amp;b.mp3'), 'a&amp;b.mp3');
  });
});
