// 线上刮削客户端：iTunes / QQ 音乐 / 网易云（走本机 /scrape 代理，避免跨域和 403）
import { getJson } from './util.js';
import { normText, titleMatch, toSimplified } from './util.js';

  // iTunes 搜索限速：一次刮几百首很容易被限流，被限流的歌会静默失败（就没封面了）
  const SCRAPE_MIN_GAP = 700;    // 两次搜索之间的最小间隔（毫秒）
  const SCRAPE_RETRY = 2;        // 失败重试次数
  let scrapeGate = Promise.resolve();
  let scrapeLastAt = 0;
  function scrapeThrottle() {
    const p = scrapeGate.then(async () => {
      const wait = scrapeLastAt + SCRAPE_MIN_GAP - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      scrapeLastAt = Date.now();
    });
    scrapeGate = p.catch(() => {});
    return p;
  }
  export async function itunesSearch(term) {
    const url = `${ITUNES_SEARCH}?term=${encodeURIComponent(term)}&entity=song&limit=8`;
    let lastErr = null;
    for (let i = 0; i <= SCRAPE_RETRY; i++) {
      await scrapeThrottle();
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (res.status === 403 || res.status === 429 || res.status === 503) {
          // 被限流了：等久一点再试
          lastErr = new Error(`接口返回 ${res.status}`);
          await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
          continue;
        }
        if (!res.ok) throw new Error(`接口返回 ${res.status}`);
        return await res.json();
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      }
    }
    throw lastErr || new Error('搜索失败');
  }
  // 刮削优先走本机代理 /scrape：iTunes 的搜索接口在部分网络里会直接 403，
  // 代理会按 iTunes → QQ 音乐 → 网易云音乐的顺序换着试（服务器端还统一限速）。
  // 页面不是本机 serve.mjs 起的时才退回直连 iTunes。
  const SCRAPE_SRC_CN = { itunes: 'iTunes', qq: 'QQ 音乐', netease: '网易云音乐' };
  export async function scrapeSearch(term, source) {
    const url = `/scrape?term=${encodeURIComponent(term)}` + (source ? `&source=${source}` : '');
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`刮削接口返回 ${res.status}`);
    const j = await res.json();
    if (!j || j.ok === false) throw new Error((j && j.error) || '刮削接口出错');
    return j;
  }
  export function itunesItems(data) {
    return (data.results || []).filter((r) => r.artworkUrl100).map((r) => ({
      title: r.trackName || '',
      artist: r.artistName || '',
      album: r.collectionName || '',
      year: r.releaseDate ? new Date(r.releaseDate).getFullYear() : null,
      art: r.artworkUrl100.replace(/100x100/, '600x600')
    }));
  }
  // 在搜索结果里挑最像这首歌的一条；对不上歌名就当没刮到
  // （免得把不相干的歌名/封面按到这首歌上）
  export async function scrapePick(term, title, artist, source) {
    if (!term) return { best: null, why: '没有可搜的关键词', source: '', down: false };
    let j = null;
    try {
      j = await scrapeSearch(term, source);
    } catch (e) {
      // 代理不可用（页面不是本机 serve.mjs 起的）→ 直连 iTunes 兜底
      try { j = { source: 'itunes', items: itunesItems(await itunesSearch(term)) }; }
      catch (e2) { return { best: null, why: `搜索失败（${e2.message || e2}）`, source: source || 'itunes', down: true }; }
    }
    const items = (j.items || []).filter((r) => r && r.title && r.art);
    const srcName = SCRAPE_SRC_CN[j.source] || SCRAPE_SRC_CN[source] || '搜索源';
    const err = ((j.tried || []).find((t) => t.error) || {}).error || '';
    const down = !items.length && !!err;
    if (!items.length) {
      return { best: null, why: down ? `${srcName}用不了（${err}）` : `${srcName}上搜不到`, source: j.source || source || '', down };
    }
    const want = normText(title);
    // 已经写成简体的优先（不同源的写法不同：iTunes 是繁体，QQ / 网易云是简体）
    const isSimp = (v) => !v || toSimplified(String(v)) === String(v);
    const exact = items.filter((r) => normText(r.title) === want);
    const best = exact.find((r) => artist && normText(r.artist) === normText(artist) && isSimp(r.title) && isSimp(r.artist)) ||
      exact.find((r) => isSimp(r.title) && isSimp(r.artist)) ||
      exact[0] ||
      items.find((r) => artist && normText(r.artist) === normText(artist)) ||
      items[0];
    if (!titleMatch(best.title, title)) return { best: null, why: `${srcName}上搜到了但歌名对不上（${best.title}）`, source: j.source || '', down: false };
    return { best, why: '', source: j.source || '', down: false };
  }
  // 依次试 iTunes → QQ 音乐 → 网易云音乐；某个源整个不可用（如 403）时直接换下一个，
  // 不在它身上白费时间。整首歌最多试 SCRAPE_MAX_TRIES 次，避免卡很久。
  const SCRAPE_MAX_TRIES = 4;
  // 中文歌先问简中的曲库（QQ 音乐、网易云音乐），非中文歌才先问 iTunes。
  // 不给 source 时由服务器按关键词自己挑顺序（见 serve.mjs 的 scrapeOrderFor）。
  const CJK_RE = /[\u3400-\u9fff]/;
  export async function scrapeMeta(artist, title) {
    if (!normText(title)) return { meta: null, why: '没有歌名' };
    const terms = [[artist, title].filter(Boolean).join(' ').trim(), title]
      .filter(Boolean)
      .filter((t, i, a) => a.indexOf(t) === i);
    // null = 交给服务器按语言挑顺序；后面再接两个「点名」的源，
    // 防的是「自动挑的那个源搜到了但歌名对不上」。
    const sources = CJK_RE.test(`${title} ${artist}`) ? [null, 'qq', 'netease'] : [null, 'itunes'];
    let why = '';
    let tries = 0;
    for (const src of sources) {
      for (const term of terms) {
        if (tries >= SCRAPE_MAX_TRIES) break;
        tries++;
        const r = await scrapePick(term, title, artist, src || undefined);
        if (!r.best) {
          why = r.why || why;
          if (r.down) break;      // 这个源整个用不了，换下一个源（不必再换关键词）
          continue;
        }
        const best = r.best;
        // iTunes 的中文条目几乎都是繁体（「回到過去」「蘇格拉沒有底」），曲库是简体，
        // 刮到以后统一转成简体再显示 / 写回曲库，不然同一个库一半简体一半繁体。
        const simp = (v) => (v ? toSimplified(String(v)) : '');
        return {
          meta: {
            title: simp(best.title),
            artist: simp(best.artist),
            album: simp(best.album),
            year: best.year || null,
            art: best.art
          },
          why: ''
        };
      }
    }
    return { meta: null, why: why || '搜不到' };
  }
