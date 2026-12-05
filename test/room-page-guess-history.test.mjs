// GTS-37：猜歌输入框里的 ↑ / ↓ 翻出这次猜歌（这一首这一轮）提交过的猜测。
//
// 缝：js/room-page/guess-history.mjs（纯状态机）+ js/room-page/dom.mjs 的
// focusGuessInput（它说「进了新的一首 / 新的一轮」的那一下，调用方据此清历史）
// + js/room-page/arena.mjs 的接线（提交成功后记一条 / 换歌换轮清零）。
// 不开浏览器：输入框是替身，替的是浏览器环境，不是产品代码。
//
// 这些判据都是跟人问过才定的（ grilling 的结论），别自己改：
//   ① ↑ 一路往回退（更旧），配 ↓ 往回走；
//   ② ↓ **只在翻历史时接管** —— 平时按 ↓ 仍是浏览器原生行为（macOS 上是「光标到行尾」，
//      编辑长歌名全靠它）；
//   ③ 翻走的时候改过的字留在那一格，回头 ↑ 还看得到改过的版本；
//   ④ 开始翻之前输入框里那行字（草稿）要能翻回来；
//   ⑤ 一条历史都没有时 ↑ 不接管；带修饰键的、中文输入法组字中的 ↑↓ 都不接管；
//   ⑥ 换歌 / 换轮就清（跟输入框清空的时机一致）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// arena.mjs 造实例时读一次 window.innerWidth（分数榜默认展开与否）——Node 里没有 window，
// 给一个最小的替身：这个替身只补它读的那一个字段，别顺手加更多。
globalThis.window = { innerWidth: 1200 };

const { createGuessHistory, GUESS_HISTORY_LIMIT } = await import('../js/room-page/guess-history.mjs');
const { createDom } = await import('../js/room-page/dom.mjs');
const { createArena } = await import('../js/room-page/arena.mjs');

// 输入框替身：产品代码只要 value 与 setSelectionRange 两样
function mkInput(value = '') {
  return {
    value,
    selection: null,
    setSelectionRange(a, b) { this.selection = [a, b]; },
  };
}

const up = (extra = {}) => ({ key: 'ArrowUp', ...extra });
const down = (extra = {}) => ({ key: 'ArrowDown', ...extra });

describe('猜歌输入历史（↑ / ↓）', () => {
  test('一条历史都没有时 ↑ 不接管，交给浏览器的原生行为', () => {
    const h = createGuessHistory();
    const input = mkInput('北京');
    assert.equal(h.handleKey(up(), input), false);
    assert.equal(input.value, '北京');
  });

  test('↑ 翻出最近提交过的那条，连按往更旧翻，到最旧那条停住', () => {
    const h = createGuessHistory();
    h.record('第一次');
    h.record('第二次');
    const input = mkInput('');
    assert.equal(h.handleKey(up(), input), true);
    assert.equal(input.value, '第二次');
    h.handleKey(up(), input);
    assert.equal(input.value, '第一次');
    h.handleKey(up(), input);            // 已经最旧了：停住，但仍然算接管
    assert.equal(input.value, '第一次');
  });

  test('翻出来的字落在输入框里，光标在末尾（可以接着改）', () => {
    const h = createGuessHistory();
    h.record('第二次');
    const input = mkInput('');
    h.handleKey(up(), input);
    assert.equal(input.value, '第二次');
    assert.deepEqual(input.selection, [3, 3]);
  });

  test('↓ 在没翻历史的时候不接管（平时留给原生）', () => {
    const h = createGuessHistory();
    h.record('第一次');
    const input = mkInput('');
    assert.equal(h.handleKey(down(), input), false);
    assert.equal(input.value, '');
  });

  test('翻历史时 ↓ 往前走，最后回到开始翻之前那行字', () => {
    const h = createGuessHistory();
    h.record('第一次');
    h.record('第二次');
    const input = mkInput('草稿');
    h.handleKey(up(), input);
    assert.equal(input.value, '第二次');
    h.handleKey(down(), input);
    assert.equal(input.value, '草稿');
    h.handleKey(down(), input);          // 已经回到草稿：停住
    assert.equal(input.value, '草稿');
  });

  test('翻出来就地改的字留在那一格，回头 ↑ 还看得到改过的版本', () => {
    const h = createGuessHistory();
    h.record('第一次');
    h.record('第二次');
    const input = mkInput('草稿');
    h.handleKey(up(), input);
    input.value = '第二次改';             // 就地改错别字
    h.handleKey(down(), input);           // 往前走：改字留在那一格
    assert.equal(input.value, '草稿');
    h.handleKey(up(), input);             // 回头：看到的是改过的版本
    assert.equal(input.value, '第二次改');
  });

  test('带修饰键的 ↑↓ 不接管；中文输入法组字中的 ↑↓ 也不接管', () => {
    const h = createGuessHistory();
    h.record('第一次');
    const input = mkInput('');
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
      assert.equal(h.handleKey(up(mod), input), false, `↑ + ${Object.keys(mod)[0]}`);
      assert.equal(h.handleKey(down(mod), input), false, `↓ + ${Object.keys(mod)[0]}`);
    }
    assert.equal(h.handleKey(up({ isComposing: true }), input), false);
    assert.equal(input.value, '');
  });

  test('连着提交同一条只留一条（历史里连着两行一样的字像坏了）', () => {
    const h = createGuessHistory();
    h.record('甲');
    h.record('甲');
    const input = mkInput('');
    h.handleKey(up(), input);
    assert.equal(input.value, '甲');
    h.handleKey(up(), input);            // 只有一条 ⇒ 按到底还是它
    assert.equal(input.value, '甲');
  });

  test('提交之后退出翻历史状态：下一次 ↑ 翻的是最新那条', () => {
    const h = createGuessHistory();
    h.record('甲');
    const input = mkInput('');
    h.handleKey(up(), input);            // 翻到「甲」
    h.record('乙');                     // 又提交了一条（record 会退出翻历史）
    input.value = '';
    h.handleKey(up(), input);
    assert.equal(input.value, '乙');
  });

  test('reset 把这一首这一轮的历史清干净', () => {
    const h = createGuessHistory();
    h.record('甲');
    h.reset();
    const input = mkInput('');
    assert.equal(h.handleKey(up(), input), false);
    assert.equal(input.value, '');
  });

  test('历史最多留 GUESS_HISTORY_LIMIT 条，超出丢最老的', () => {
    const h = createGuessHistory();
    const total = GUESS_HISTORY_LIMIT + 3;
    for (let i = 1; i <= total; i++) h.record(`第${i}条`);
    const input = mkInput('');
    h.handleKey(up(), input);
    assert.equal(input.value, `第${total}条`);
    for (let i = 0; i < GUESS_HISTORY_LIMIT + 5; i++) h.handleKey(up(), input);
    assert.equal(input.value, '第4条');   // 第 1~3 条被丢了
  });
});

describe('focusGuessInput 的作用域键（换歌 / 换轮 ⇒ 历史清零）', () => {
  test('同一首歌同一轮只报一次「新的」；换歌或换轮才报', () => {
    const dom = createDom();
    const els = { guessInput: { value: '上次的半截', disabled: false, focus() {} } };
    const s = { phase: 'guessing', songId: 'song-1', round: 1 };
    assert.equal(dom.focusGuessInput(s, { els }), 'song-1|1');
    assert.equal(els.guessInput.value, '');        // 新的一首 ⇒ 输入框清空
    assert.equal(dom.focusGuessInput(s, { els }), '');   // 同一作用域的重复快照：不报
    assert.equal(dom.focusGuessInput({ ...s, round: 2 }, { els }), 'song-1|2');   // 换轮
    assert.equal(dom.focusGuessInput({ ...s, songId: 'song-2' }, { els }), 'song-2|1');  // 换歌
  });

  test('不在猜歌相位时不报（大厅、副歌都不算「进新的一首」）', () => {
    const dom = createDom();
    const els = { guessInput: { value: '', disabled: false, focus() {} } };
    assert.equal(dom.focusGuessInput({ phase: 'lobby', songId: 's', round: 1 }, { els }), '');
    assert.equal(dom.focusGuessInput({ phase: 'chorus', songId: 's', round: 1 }, { els }), '');
  });
});

describe('arena 的接线（提交成功后记一条；被拒的不记）', () => {
  // 一个只够 submitGuess 用的最小 arena：真身只有 submitGuess 与 handleGuessHistoryKey
  function mkArena(apiReply) {
    const els = { guessInput: mkInput('') };
    const status = [];
    const arena = createArena({
      mode: 'solo',
      els,
      hooks: {
        toast: { showToast() {}, pushLocalLine() {} },
        api: async () => apiReply,
        setStatus: (t, tone) => status.push([t, tone]),
        renderChat: () => {},
        getRoomId: () => 'room-1',
        getState: () => null,
      },
    });
    return { arena, els, status };
  }

  test('服务端收下了（猜错也算）⇒ 输入框清空、历史里多一条', async () => {
    const { arena, els } = mkArena({ ok: true, correct: false });
    els.guessInput.value = '北京';
    await arena.submitGuess();
    assert.equal(els.guessInput.value, '');
    assert.equal(arena.handleGuessHistoryKey({ key: 'ArrowUp' }), true);
    assert.equal(els.guessInput.value, '北京');
  });

  test('服务端拒收 ⇒ 那条还留在输入框里，也不进历史', async () => {
    const { arena, els } = mkArena({ ok: false, error: '现在还不能猜' });
    els.guessInput.value = '北京';
    await arena.submitGuess();
    assert.equal(els.guessInput.value, '北京');       // 没发出去 ⇒ 框里还留着
    assert.equal(arena.handleGuessHistoryKey({ key: 'ArrowUp' }), false);   // 一条历史都没有
    assert.equal(els.guessInput.value, '北京');
  });
});
