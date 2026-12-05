// 唱机的影：转动的唱片身上不许挂「偏了位置」的影。
//
// 缝：css/app.css 的 `.platter`（整张在转，animation:spin）与 `.stage::before`（不转的那层）。
// 不开浏览器：只读 CSS 文本。
//
// 为什么要有这个测试：
//   唱片在转，它身上的影也跟着转 —— 一团偏移的黑色影子绕着盘沿跑。
//   这在深色下不明显（底色本来就黑），浅色下一眼就看见「有团黑影子在跟着转」。
//   影子的位置是 CSS 里的一行字，肉眼只在转起来的那几秒里才看得出来，
//   所以让机器对着源码盯：转动的元素上，只许有不偏移的影。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

/** 取一条规则的内容：`.platter{…}` / `.stage::before{…}` */
function rule(css, selector) {
  const at = css.indexOf(selector + '{');
  assert.ok(at >= 0, `css/app.css 里没有 ${selector}`);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

/** 取 box-shadow 的值（可能跨好几行） */
function boxShadow(css, selector) {
  const body = rule(css, selector);
  const m = body.match(/box-shadow\s*:\s*([^;]+);/);
  return m ? m[1] : '';
}

/** 把 box-shadow 拆成一层层的 [颜色, x, y, 模糊, 扩散, 是否 inset] */
function layers(value) {
  // 先把颜色抠掉，剩下的才是「几 px 几 px 几 px 几 px」那几个数
  // （CSS 里 0 可以不写单位，得认这种写法）
  const px = (v) => (v === undefined ? '0px' : (v.endsWith('px') ? v : `${v}px`));
  return value.split(/,(?![^(]*\))/).map((raw) => {
    const s = raw.trim();
    const inset = /\binset\b/.test(s);
    const noColor = s.replace(/rgba?\([^)]*\)/g, ' ').replace(/#[0-9a-f]{3,8}/gi, ' ');
    const nums = noColor.match(/-?[\d.]+(?:px)?/g) || [];
    return { raw: s, inset, x: px(nums[0]), y: px(nums[1]) };
  }).filter((l) => l.raw);
}

describe('转动的唱片', () => {
  const css = read('css/app.css');

  test('唱片确实在转（这条测试的前提）', () => {
    assert.ok(/animation\s*:\s*spin/.test(rule(css, '.platter')), '.platter 没有转起来');
  });

  test('唱片身上的影不许有偏移（偏了就会跟着转，绕着盘沿跑）', () => {
    const shadow = boxShadow(css, '.platter');
    assert.ok(shadow, '.platter 没有 box-shadow');
    for (const l of layers(shadow)) {
      if (l.inset) continue;                       // inset 的影是画在里面的，转起来不动
      assert.equal(l.x, '0px', `唱片身上这层影偏了横：${l.raw}`);
      assert.equal(l.y, '0px', `唱片身上这层影偏了竖：${l.raw}`);
    }
  });

  test('唱片中心那张封面标签也一样（它跟着唱片转）', () => {
    const shadow = boxShadow(css, '.label');
    for (const l of layers(shadow)) {
      if (l.inset) continue;
      assert.equal(l.x, '0px', `标签上这层影偏了横：${l.raw}`);
      assert.equal(l.y, '0px', `标签上这层影偏了竖：${l.raw}`);
    }
  });

  test('压在台面上的那圈影挪到了不转的那层（.stage::before）', () => {
    const shadow = boxShadow(css, '.stage::before');
    assert.ok(shadow, '.stage::before 上没有影（唱片就浮在那儿了）');
    assert.ok(/var\(--shadow-strong\)/.test(shadow), '那圈影没用主题 token（浅色下会是纯黑）');
  });
});
