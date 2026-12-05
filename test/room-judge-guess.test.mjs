// GTS-40：猜歌判定不再有「部分匹配」—— 歌名少写一个字就不算对。
//
// 缝：服务端判定猜歌的那一个纯函数 judgeGuess()（js/room.mjs）—— 单排与拍卖共用它。
// 背景：旧规则是「短猜长只要覆盖歌名六成（向上取整）就算对」⇒ 3 字歌名《蓝莲花》写「蓝莲」
// （2 字）就蒙对了。口径改成「去掉歌手名之后必须与歌名完全一致」（用户 2026-12-05 定的）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { judgeGuess } from '../js/room.mjs';

describe('judgeGuess —— 歌名必须写全', () => {
  test('少写一个字不算对（GTS-40 回归）', () => {
    assert.equal(judgeGuess('蓝莲', '蓝莲花', '许巍'), false);
    // 同一个形状：3 字歌名去掉一个字（旧规则里 ceil(3×0.6)=2 就够线）
    assert.equal(judgeGuess('七里', '七里香', '周杰伦'), false);
    // 长歌名同理：少两个字（3/5）不算对
    assert.equal(judgeGuess('莫名', '莫名其妙', '五月天'), false);
    // 歌名里的「的」也是歌名的字：省掉不算对
    assert.equal(judgeGuess('我歌声里', '我的歌声里', '五月天'), false);
  });

  test('写全了就对', () => {
    assert.equal(judgeGuess('蓝莲花', '蓝莲花', '许巍'), true);
    assert.equal(judgeGuess('十年', '十年', '陈奕迅'), true);
    assert.equal(judgeGuess('我的歌声里', '我的歌声里', '五月天'), true);
  });

  test('猜得比歌名长、只是里面恰好含着歌名，不算对', () => {
    assert.equal(judgeGuess('十年后', '十年', '陈奕迅'), false);
    assert.equal(judgeGuess('二十年后', '十年', '陈奕迅'), false);
    assert.equal(judgeGuess('七里香的后花园', '七里香', '周杰伦'), false);
    assert.equal(judgeGuess('蓝莲花啊', '蓝莲花', '许巍'), false);
  });

  test('括号里的内容、大小写、繁简、全半角、空格标点都不算差异', () => {
    assert.equal(judgeGuess('七里香（Live）', '七里香', '周杰伦'), true);
    assert.equal(judgeGuess('《七里香》', '七里香', '周杰伦'), true);
    assert.equal(judgeGuess('十年 (Live)', '十年', '陈奕迅'), true);
    assert.equal(judgeGuess('藍蓮花', '蓝莲花', '许巍'), true);
    assert.equal(judgeGuess('ＬＯＶＥ', 'love', 'X'), true);
    assert.equal(judgeGuess('love', 'LOVE', 'X'), true);
    assert.equal(judgeGuess('七里 香。', '七里香', '周杰伦'), true);
  });

  test('写了歌手名也算对', () => {
    assert.equal(judgeGuess('周杰伦的七里香', '七里香', '周杰伦'), true);
    assert.equal(judgeGuess('七里香 周杰伦', '七里香', '周杰伦'), true);
    assert.equal(judgeGuess('七里香周杰伦', '七里香', '周杰伦'), true);
    // 只写歌手名不算对
    assert.equal(judgeGuess('周杰伦', '七里香', '周杰伦'), false);
  });

  test('歌名 - 歌手那个形态：只认歌名那一截', () => {
    assert.equal(judgeGuess('十年 - 陈奕迅', '十年', '陈奕迅'), true);
    assert.equal(judgeGuess('十年', '十年 - 陈奕迅', '陈奕迅'), true);
  });

  test('空的 / 只有歌名里一部分的猜测都不算对', () => {
    assert.equal(judgeGuess('', '蓝莲花', '许巍'), false);
    assert.equal(judgeGuess('   ', '蓝莲花', '许巍'), false);
    assert.equal(judgeGuess('蓝', '蓝莲花', '许巍'), false);
  });
});
