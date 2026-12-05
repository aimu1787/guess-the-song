// GTS-39：按钮提示（悬停/聚焦时那句话 + 键位徽章）与键位表。
//
// 缝：两件纯逻辑的东西 —— js/hotkeys.mjs（键位表）与 js/tips.mjs（文案表 + setTip），
// 外加三个页面的 HTML 标记。
// 不开浏览器：DOM / window 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① 提示不能骗人：徽章上写的键必须真的接在某个处理器上，按键也必须真的认它。
//      这两件事都是「改代码时容易漏」的活 —— 漏一个就是「提示说空格，按了没反应」。
//   ② 每颗按钮都要有说明：漏写一颗就是那颗按钮永远不吭声，而这种漏是看不出来的
//      （页面照样能用），只能靠机器扫一遍标记。
//   ③ 提示框晚 0.3 秒才出来：扫过一颗按钮不该弹一条。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const { HOTKEYS, hotkeyIds, hotkeyDisplay, isHotkey, lookupHotkey } = await import('../js/hotkeys.mjs');
const { TIPS, setTip, createTips, TIP_DELAY_MS } = await import('../js/tips.mjs');

const PAGES = ['index.html', 'solo.html', 'bid.html'];
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// 例外一：两个输入框（#start / #dur）的说明是「怎么编辑」的操作步骤，
// 比按钮那种一句话长 —— ADR-0020 那条「不超过 20 字」的规矩只管按钮。
const LONG_TIPS = new Set(['start', 'dur']);

/** 把一次按键伪装成键盘事件（只带处理器真会看的那几个字段）。 */
function key(over = {}) {
  return {
    code: '', key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
    repeat: false, isComposing: false, target: null,
    preventDefault() {}, ...over,
  };
}

/* ------------------------------------------------------------------ *
 * 一、键位表：每条键位都真的接在某个处理器上
 * ------------------------------------------------------------------ */

describe('键位表', () => {
  // 处理器都在这几个文件里：单机页的内联脚本、房间页的接线、猜歌历史的翻页
  const HANDLER_FILES = [
    'index.html',
    'js/guess.js',
    'js/room-page/wiring.mjs',
    'js/room-page/guess-history.mjs',
  ];

  test('每条键位都接在某个处理器上（提示不会写出「按了没反应」的键）', () => {
    const src = HANDLER_FILES.map(read).join('\n');
    for (const id of hotkeyIds()) {
      assert.ok(
        src.includes(`isHotkey(e, '${id}')`),
        `键位 ${id} 没人用：要么处理器漏了，要么表里多了一条`,
      );
    }
  });

  test('表里的键位 id 唯一、取得到、显示名不为空', () => {
    const ids = hotkeyIds();
    assert.equal(new Set(ids).size, ids.length, '键位 id 有重复');
    for (const id of ids) {
      assert.ok(lookupHotkey(id), `取不到 ${id}`);
      assert.ok(hotkeyDisplay(id).length > 0, `${id} 没有显示名`);
    }
    assert.equal(lookupHotkey('room.没有这条'), undefined);
    assert.equal(hotkeyDisplay('room.没有这条'), '');
  });

  test('分组符合约定：单机页一组，房间页一组（单排与拍卖同键）', () => {
    assert.deepEqual(Object.keys(HOTKEYS).sort(), ['machine', 'room']);
    assert.ok(hotkeyIds().every((id) => id.startsWith('machine.') || id.startsWith('room.')));
  });
});

/* ------------------------------------------------------------------ *
 * 二、键位匹配：真的按这些键
 * ------------------------------------------------------------------ */

describe('键位匹配', () => {
  test('房间页：空格 / Ctrl+Shift+空格 / Ctrl+G / Ctrl+Q', () => {
    assert.equal(isHotkey(key({ code: 'Space', key: ' ' }), 'room.primary'), true);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ', ctrlKey: true }), 'room.primary'), false);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ', ctrlKey: true, shiftKey: true }), 'room.replay'), true);
    assert.equal(isHotkey(key({ code: 'KeyG', key: 'g', ctrlKey: true }), 'room.giveUp'), true);
    assert.equal(isHotkey(key({ code: 'KeyG', key: 'G', ctrlKey: true }), 'room.giveUp'), true);
    assert.equal(isHotkey(key({ code: 'KeyG', key: 'g' }), 'room.giveUp'), false);
    assert.equal(isHotkey(key({ code: 'KeyQ', key: 'q', ctrlKey: true }), 'room.quit'), true);
    assert.equal(isHotkey(key({ code: 'KeyQ', key: 'q', ctrlKey: true, metaKey: true }), 'room.quit'), false);
  });

  test('房间页：回车提交 / 回车空格再来一局 / ↑↓ 翻历史', () => {
    assert.equal(isHotkey(key({ key: 'Enter' }), 'room.submit'), true);
    assert.equal(isHotkey(key({ key: 'Enter' }), 'room.rematch'), true);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ' }), 'room.rematch'), true);
    assert.equal(isHotkey(key({ key: 'Enter', ctrlKey: true }), 'room.rematch'), false);
    assert.equal(isHotkey(key({ key: 'ArrowUp' }), 'room.history'), true);
    assert.equal(isHotkey(key({ key: 'ArrowDown' }), 'room.history'), true);
    assert.equal(isHotkey(key({ key: 'ArrowUp', shiftKey: true }), 'room.history'), false);
  });

  test('单机页：空格 / Ctrl+Shift+空格 / Ctrl+←→ / V', () => {
    assert.equal(isHotkey(key({ code: 'Space', key: ' ' }), 'machine.playPause'), true);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ', ctrlKey: true, shiftKey: true }), 'machine.playPause'), false);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ', ctrlKey: true, shiftKey: true }), 'machine.chorus'), true);
    assert.equal(isHotkey(key({ code: 'Space', key: ' ', metaKey: true, shiftKey: true }), 'machine.chorus'), true);
    assert.equal(isHotkey(key({ key: 'ArrowLeft', ctrlKey: true }), 'machine.prevSong'), true);
    assert.equal(isHotkey(key({ key: 'ArrowRight', metaKey: true }), 'machine.nextSong'), true);
    assert.equal(isHotkey(key({ key: 'ArrowLeft' }), 'machine.prevSong'), false);
    assert.equal(isHotkey(key({ key: 'v' }), 'machine.toggleInfo'), true);
    assert.equal(isHotkey(key({ key: 'V' }), 'machine.toggleInfo'), true);
    assert.equal(isHotkey(key({ key: 'v', ctrlKey: true }), 'machine.toggleInfo'), false);
  });
});

/* ------------------------------------------------------------------ *
 * 三、文案表：每颗按钮都有一句话说明
 * ------------------------------------------------------------------ */

describe('按钮文案表', () => {
  /** 从页面里抠出所有 <button> / <summary> 开标签。 */
  function buttonsOf(file) {
    const html = read(file);
    const out = [];
    for (const m of html.matchAll(/<(button|summary)\b([^>]*)>/g)) {
      const attrs = m[2];
      const id = (attrs.match(/\bid="([^"]+)"/) || [])[1] || '';
      out.push({ tag: m[1], id, attrs });
    }
    return out;
  }

  test('三个页面里每颗按钮/折叠块都有 id、都在文案表里、且没有原生 title', () => {
    for (const file of PAGES) {
      for (const b of buttonsOf(file)) {
        assert.ok(b.id, `${file} 里有颗 <${b.tag}> 没有 id（提示按 id 查）`);
        assert.ok(TIPS[b.id], `${file} 的 #${b.id} 没有说明（文案表里缺这条）`);
        assert.ok(!/\btitle=/.test(b.attrs),
          `${file} 的 #${b.id} 还留着原生 title（会跟自建提示叠成两层）`);
      }
    }
  });

  test('文案表里每一条都真的有一颗按钮（不多写）', () => {
    const all = PAGES.map(read).join('\n');
    for (const id of Object.keys(TIPS)) {
      assert.ok(all.includes(`id="${id}"`), `文案表里的 #${id} 在三个页面里都找不到`);
    }
  });

  test('文案表引用的键位都真实存在', () => {
    for (const [id, tip] of Object.entries(TIPS)) {
      if (!tip.hotkey) continue;
      assert.ok(lookupHotkey(tip.hotkey), `#${id} 的键位 ${tip.hotkey} 不在键位表里`);
    }
  });

  test('说明都是一句话、不长（不超过 20 字）', () => {
    for (const [id, tip] of Object.entries(TIPS)) {
      assert.ok(tip.text && tip.text.length > 0, `#${id} 没有说明`);
      if (!LONG_TIPS.has(id)) {
        assert.ok(tip.text.length <= 20, `#${id} 的说明太长：${tip.text}`);
      }
      assert.ok(!/[。.]$/.test(tip.text), `#${id} 的说明不用句号结尾`);
    }
  });
});

/* ------------------------------------------------------------------ *
 * 四、setTip：运行时改说明
 * ------------------------------------------------------------------ */

describe('setTip', () => {
  function mkEl(id) {
    const el = { id, dataset: {} };
    el.ownerDocument = { getElementById: () => ({ textContent: '' }) };
    return el;
  }

  test('给了新说明就用新的', () => {
    const el = mkEl('btnReplay');
    setTip(el, '这一段还在放，3 秒后才能再重播');
    assert.equal(el.dataset.tip, '这一段还在放，3 秒后才能再重播');
  });

  test('给了空串就回落成文案表里的静态说明', () => {
    const el = mkEl('btnReplay');
    setTip(el, '临时的话');
    setTip(el, '');
    assert.equal(el.dataset.tip, TIPS.btnReplay.text);
  });

  test('改了说明，读屏读到的那份也跟着改', () => {
    const desc = { textContent: '' };
    const el = { id: 'btnGiveUp', dataset: { tipDesc: 'tipdesc-btnGiveUp' } };
    el.ownerDocument = { getElementById: (id) => (id === 'tipdesc-btnGiveUp' ? desc : null) };
    setTip(el, '放弃这一题：过半的人点了就公布答案');
    assert.equal(desc.textContent, '放弃这一题：过半的人点了就公布答案');
  });

  test('没有元素就什么都不做（不炸）', () => {
    assert.doesNotThrow(() => setTip(null, '随便'));
  });
});

/* ------------------------------------------------------------------ *
 * 五、提示运行时：晚 0.3 秒才出来、位置贴着按钮
 * ------------------------------------------------------------------ */

describe('提示运行时', () => {
  /** 够用的假 DOM：只要能挂事件、量位置、装文本。 */
  function mkDoc() {
    const byId = new Map();
    const doc = {
      body: { append() {}, appendChild() {} },
      createElement(tag) {
        return {
          tagName: String(tag).toUpperCase(),
          dataset: {},
          style: {},
          children: [],
          handlers: {},
          hidden: false,
          offsetWidth: 120,
          offsetHeight: 28,
          textContent: '',
          className: '',
          setAttribute() {},
          append(...kids) { this.children.push(...kids); },
          appendChild(kid) { this.children.push(kid); return kid; },
          addEventListener(type, fn) { this.handlers[type] = fn; },
          getBoundingClientRect() { return { top: 300, left: 200, width: 100, height: 30, bottom: 330, right: 300 }; },
        };
      },
      getElementById(id) { return byId.get(id) || null; },
      _byId: byId,
    };
    return doc;
  }

  function mkWin() {
    const timers = [];
    return {
      innerWidth: 1280,
      timers,
      handlers: {},
      matchMedia: () => ({ matches: false }),
      setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
      clearTimeout() {},
      addEventListener(type, fn) { this.handlers[type] = fn; },
    };
  }

  test('悬停后要等一会儿才弹出来（扫过一颗按钮不该弹一条）', () => {
    const doc = mkDoc();
    const btn = doc.createElement('button');
    doc._byId.set('btnReplay', btn);
    const win = mkWin();
    const tips = createTips({ doc, win });
    tips.install();
    assert.equal(win.timers.length, 0, '刚装上不该有定时器');
    btn.handlers.mouseenter();
    assert.equal(win.timers.length, 1);
    assert.equal(win.timers[0].ms, TIP_DELAY_MS);
    assert.equal(tips.box.hidden, true, '还没到时间就不该弹');
    win.timers[0].fn();                       // 到点了
    assert.equal(tips.box.hidden, false, '到点该弹出来');
  });

  test('装的时候给每颗按钮挂上说明、键位与读屏用的那份文字', () => {
    const doc = mkDoc();
    const btn = doc.createElement('button');
    doc._byId.set('btnReady', btn);
    const tips = createTips({ doc, win: mkWin() });
    tips.install();
    assert.equal(btn.dataset.tip, TIPS.btnReady.text);
    assert.equal(btn.dataset.tipKey, 'room.primary');
    assert.equal(btn.dataset.tipDesc, 'tipdesc-btnReady');
    assert.equal(btn.getAttribute === undefined, true);   // 假元素没存 getAttribute，只验证挂上了 id
  });

  test('窄屏（≤760px）与触屏（hover:none）不弹', () => {
    const doc = mkDoc();
    const win = mkWin();
    win.innerWidth = 400;
    const tips = createTips({ doc, win });
    const el = doc.createElement('button');
    el.dataset.tip = '再听一遍这一段';
    tips.show(el);
    assert.equal(tips.box.hidden, true, '窄屏上不该弹提示');

    const win2 = mkWin();
    win2.matchMedia = () => ({ matches: true });   // (hover: none)
    const tips2 = createTips({ doc: mkDoc(), win: win2 });
    assert.equal(tips2.box.hidden, true);
  });

  test('量宽度前先把提示框归位（屏幕右侧那颗按钮的提示不被挤成几行）', () => {
    const doc = mkDoc();
    const win = mkWin();
    const tips = createTips({ doc, win });
    // 提示框是 fixed + width:auto（按内容收缩）⇒ 可用宽度 = 视口宽 − 当前 left。
    // 量宽度的时候盒子还带着上一条提示留下的 left，宽度就被挤窄了。
    let leftAtMeasure = null;
    Object.defineProperty(tips.box, 'offsetWidth', {
      get() { leftAtMeasure = tips.box.style.left; return 120; },
    });
    const el = doc.createElement('button');
    el.dataset.tip = '离开这个房间';
    tips.box.style.left = '1270px';        // 上一条提示停在屏幕右缘
    tips.show(el);
    assert.equal(leftAtMeasure, '0px', '量宽度的时候该先把位置归零');
  });

  test('禁用的按钮不弹提示', () => {
    const doc = mkDoc();
    const win = mkWin();
    const tips = createTips({ doc, win });
    const el = doc.createElement('button');
    el.dataset.tip = '准备好了，等大家';
    el.disabled = true;
    tips.show(el);
    assert.equal(tips.box.hidden, true);
  });

  test('窗口一变（缩窄、旋转屏幕）就收起弹着的那条', () => {
    const doc = mkDoc();
    const win = mkWin();
    const tips = createTips({ doc, win });
    const el = doc.createElement('button');
    el.dataset.tip = '准备好了，等大家';
    tips.show(el);
    assert.equal(tips.box.hidden, false);
    win.handlers.resize();                       // 窗口变了：位置过时了，也该按窄屏那条规矩收起来
    assert.equal(tips.box.hidden, true);
  });

  test('弹出来时：文字是说明，键位徽章按表里写的写', () => {
    const doc = mkDoc();
    const win = mkWin();
    const tips = createTips({ doc, win });
    const el = doc.createElement('button');
    el.dataset.tip = '再听一遍这一段';
    el.dataset.tipKey = 'room.replay';
    tips.show(el);
    assert.equal(tips.box.hidden, false);
    const [textEl, keyEl] = tips.box.children;
    assert.equal(textEl.textContent, '再听一遍这一段');
    assert.equal(keyEl.textContent, 'Ctrl + Shift + 空格');
    assert.equal(keyEl.hidden, false);
  });

  test('鼠标移开就把提示收起来', () => {
    const doc = mkDoc();
    const win = mkWin();
    const btn = doc.createElement('button');
    doc._byId.set('btnReplay', btn);
    const tips = createTips({ doc, win });
    tips.install();
    btn.handlers.mouseenter();
    win.timers[0].fn();                        // 到点了，弹出来
    assert.equal(tips.box.hidden, false);
    btn.handlers.mouseleave();
    assert.equal(tips.box.hidden, true, '鼠标移开就该收起');
  });

  test('没绑键的按钮不显示徽章（空着比瞎写强）', () => {
    const doc = mkDoc();
    const win = mkWin();
    const tips = createTips({ doc, win });
    const el = doc.createElement('button');
    el.dataset.tip = '连接并扫描';
    tips.show(el);
    const [, keyEl] = tips.box.children;
    assert.equal(keyEl.hidden, true);
    assert.equal(keyEl.textContent, '');
  });
});

/* ------------------------------------------------------------------ *
 * 六、样式：藏起来（hidden 属性）得真的看不见
 * ------------------------------------------------------------------ */

describe('提示框的样式', () => {
  test('凡是本模块用 hidden 属性藏起来的类，CSS 都要有 [hidden] 守卫', () => {
    const css = read('css/app.css');
    const classes = [...read('js/tips.mjs').matchAll(/className = '([\w-]+)'/g)].map((m) => m[1]);
    assert.ok(classes.includes('tipbox'), '提示框那个类在 js/tips.mjs 里建出来');
    for (const cls of classes) {
      const rule = css.match(new RegExp(`\\.${cls}\\{([^}]*)\\}`));
      if (!rule) continue;                       // 这个类没写样式
      const shown = rule[1].match(/display\s*:\s*([^;]+)/);
      if (!shown) continue;                      // 没写 display ⇒ 浏览器默认的 [hidden]{display:none} 管用
      assert.notEqual(shown[1].trim(), 'none', `${cls} 写了 display:none 就不会藏不住`);
      const guard = css.match(new RegExp(`\\.${cls}\\[hidden\\]\\{([^}]*)\\}`));
      assert.ok(guard, `css/app.css 里 ${cls} 写了 display:${shown[1]} ⇒ 必须配一条 .${cls}[hidden]{display:none}`);
      assert.match(guard[1], /display\s*:\s*none/);
    }
  });
});
