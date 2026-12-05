// GTS-22：标签解析不许被封面帧连累（ADR-0022 的根因修复）。
//
// 缝：js/tags.js 里用到 b64()（封面转 base64）却没从 util.js 导入它 ⇒
// 一读到 APIC 封面帧就抛「b64 is not defined」⇒ parseId3 整个失败 ⇒
// 歌名 / 歌手全当没有 ⇒ 只剩文件名可猜 ⇒ 猜反了就去联网刮，还把猜出来的值写回曲库。
//
// 这个文件把那条缝钉住：带封面帧的 ID3，歌名 / 歌手 / 专辑照样解析得出来。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { parseId3 } = await import('../js/tags.js');

// ID3v2.3 的帧头：4 字节帧名 + 4 字节大小（v2.3 不是 syncsafe，是普通 32 位）+ 2 字节标志
function frame(id, body) {
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}
// 文本帧：第一个字节是编码（3 = UTF-8）
function textFrame(id, text) {
  return frame(id, Buffer.concat([Buffer.from([0x03]), Buffer.from(text, 'utf8')]));
}
// 封面帧（APIC）：编码 + MIME + 图片类型 + 描述 + 图片数据
function apicFrame() {
  return frame('APIC', Buffer.concat([
    Buffer.from([0x00]),                        // 编码 = latin1
    Buffer.from('image/jpeg\0', 'latin1'),      // MIME
    Buffer.from([0x03]),                        // 图片类型 = 正面封面
    Buffer.from('cover\0', 'latin1'),           // 描述
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])   // 一点 JPEG 头
  ]));
}
function id3Tag(frames) {
  const body = Buffer.concat(frames);
  const size = body.length;
  return Buffer.concat([
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]),   // 'ID3' v2.3
    Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]),
    body
  ]);
}

describe('GTS-22 · ID3 标签解析', () => {
  test('带封面帧的文件，歌名 / 歌手 / 专辑照样解析得出来', () => {
    const buf = id3Tag([
      textFrame('TIT2', '搁浅'),
      textFrame('TPE1', '周杰伦'),
      textFrame('TALB', '七里香'),
      apicFrame()
    ]);
    const out = parseId3(new Uint8Array(buf));
    assert.equal(out.title, '搁浅', '歌名不能因为封面帧坏掉就没了');
    assert.equal(out.artist, '周杰伦', '歌手也一样');
    assert.equal(out.album, '七里香', '专辑也一样');
    assert.ok(String(out.art || '').startsWith('data:image/jpeg;base64,'), '封面读得出来');
  });

  test('没有封面帧的文件也照样解析', () => {
    const buf = id3Tag([textFrame('TIT2', '晴天'), textFrame('TPE1', '周杰伦')]);
    const out = parseId3(new Uint8Array(buf));
    assert.equal(out.title, '晴天');
    assert.equal(out.artist, '周杰伦');
  });

  test('不是 ID3 的文件不会炸', () => {
    const out = parseId3(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
    assert.deepEqual(out, {});
  });
});
