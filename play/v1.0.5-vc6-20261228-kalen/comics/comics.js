/* 星泉战记 · 剧情漫画（章名海报 + 动态漫画）
 *
 * ComicIntro.play(entry, opts)  播放一组漫画页：
 *   opts.lines     本组台词（游戏原格式：[说话人, 中文文本, 表情]）。漫画按 cap.match（中文片段）找到对应台词；
 *                  某页需要的台词缺了（经典模式下角色已阵亡等）整页跳过，那几句照常交给 fallback。
 *   opts.text(l) / opts.who(l)   取显示文字 / 人名（游戏里传已翻译的结果）。
 *   opts.ovl(o)    图上道具文字（告示等）的显示文字。
 *   opts.lang      游戏语言代码；opts.script 'latin'（英西德法俄）或 'cjk'（简繁日韩），决定排版框、字体、打字方式。
 *   opts.labels    { auto, skip, aria } 按钮与无障碍文字。
 *   opts.label(p)  左下角进度前缀（可选）。
 *   opts.base      图片路径前缀；opts.fallback(lines) 没有画到的台词交回文字对话框。
 * ComicHook.find(lines)  按台词内容找最匹配的一组漫画（COMIC_DATA 的 360 组），没有就返回 null。
 * 字不画进图里，由这里叠加，所以 9 种语言共用一套图。
 */
(function () {
  const PAGE_W = 1536, PAGE_H = 2304;
  const MAX_SCALE = 1.08;           // 大屏上不再放大，避免字过大
  const MOVE_MS = 950;              // 画格之间的推镜时长
  const DRIFT_MS = 9000;            // 停留时的缓慢推近
  const SKIP = Symbol('skip');
  const LATIN_TEXT = /^[\u0000-ɏЀ-ӿḀ-ỿ -⁯ ]*$/;

  let root, stage, cam, flash, hud, prog, live, btnAuto, btnSkip;
  let state = null;

  function el(tag, cls, parent) { const e = document.createElement(tag); if (cls) e.className = cls; if (parent) parent.appendChild(e); return e; }
  const latin = () => state && state.opts.script === 'latin';

  /* mod6-perf-comics-v1 */
  function releaseImg(img) {
    if (!img) return;
    try {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
      img.src = '';
    } catch (_) {}
  }
  function releaseAllImgs(box) {
    if (!box || !box.querySelectorAll) return;
    box.querySelectorAll('img').forEach(releaseImg);
  }
  function releaseIdle() {
    if (state) return;
    releaseAllImgs(cam);
    releaseAllImgs(stage);
    if (cam) {
      cam.innerHTML = '';
      cam.style.transition = 'none';
      cam.style.transform = 'none';
    }
    if (stage) stage.querySelectorAll('.cm-title').forEach((t) => { releaseAllImgs(t); t.remove(); });
    if (flash && flash.getAnimations) flash.getAnimations().forEach((a) => a.cancel());
    cleanupMod17Stage();
  }

  function build() {
    if (root) return;
    root = el('div', 'cm-root gone', document.body);
    root.setAttribute('role', 'dialog');
    stage = el('div', 'cm-stage', root);
    cam = el('div', 'cm-cam', stage);
    flash = el('div', 'cm-flash', root);
    hud = el('div', 'cm-hud', root);
    btnAuto = el('button', 'cm-btn', hud); btnAuto.type = 'button';
    btnSkip = el('button', 'cm-btn', hud); btnSkip.type = 'button';
    prog = el('div', 'cm-prog', root);
    live = el('div', 'cm-live', root); live.setAttribute('aria-live', 'polite');

    btnAuto.tabIndex = -1;
    btnSkip.tabIndex = -1;
    btnAuto.addEventListener('pointerdown', (e) => e.stopPropagation());
    btnSkip.addEventListener('pointerdown', (e) => e.stopPropagation());
    btnAuto.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    btnSkip.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    btnAuto.onclick = (e) => { e.stopPropagation(); btnAuto.blur(); if (!state) return; state.auto = !state.auto; btnAuto.classList.toggle('on', state.auto); if (state.auto) advance(); };
    btnSkip.onclick = (e) => { e.stopPropagation(); btnSkip.blur(); skipAll(); };
    root.addEventListener('pointerdown', (e) => { if (e.button === 0) advance(); });
    // 播放中独占 Enter / 空格 / Esc，不让游戏本身的快捷键（结束回合、菜单等）收到
    document.addEventListener('keydown', (e) => {
      if (!state) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); advance(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); skipAll(); }
    }, true);
    window.addEventListener('resize', () => { if (state && state.mod17) applyActiveMod17Resize(); else if (state && state.view) applyCam(state.view, 0, false); });
  }

  /* ---------- 可被“跳过”打断的等待 ---------- */
  function sleep(ms) {
    return new Promise((res, rej) => {
      if (!state || state.skipped) return rej(SKIP);
      const t = setTimeout(() => { state && state.pending.delete(k); res(); }, ms);
      const k = { cancel: () => { clearTimeout(t); rej(SKIP); } };
      state.pending.add(k);
    });
  }
  function waitTap(autoMs) {          // 等玩家点击；自动模式下 autoMs 后自己走
    return new Promise((res, rej) => {
      if (!state || state.skipped) return rej(SKIP);
      let t = null;
      const k = {
        go: () => { clearTimeout(t); state.pending.delete(k); state.tap = null; res(); },
        cancel: () => { clearTimeout(t); rej(SKIP); },
      };
      state.pending.add(k); state.tap = k;
      const arm = () => { clearTimeout(t); if (state.auto) t = setTimeout(() => k.go(), autoMs); };
      k.arm = arm; arm();
    });
  }
  function advance() {
    if (!state) return;
    if (state.typing) { state.typing.finish(); return; }
    if (state.tap) { state.tap.go(); return; }
    if (state.hold) state.hold();      // 章名海报停留中：提前结束
  }
  function skipAll() {
    if (!state || state.skipped) return;
    state.skipped = true;
    if (state.typing) state.typing.finish();
    for (const k of [...state.pending]) k.cancel();
    state.pending.clear();
  }

  /* ---------- 镜头 ---------- */
  function fitRect(r, pad) {
    const W = stage.clientWidth, H = stage.clientHeight;
    let s = Math.min((W - pad * 2) / r[2], (H - pad * 2) / r[3]);
    s = Math.min(s, MAX_SCALE);
    return { s, tx: W / 2 - (r[0] + r[2] / 2) * s, ty: H / 2 - (r[1] + r[3] / 2) * s, cx: r[0] + r[2] / 2, cy: r[1] + r[3] / 2 };
  }
  function applyCam(view, ms, drift) {
    const f = fitRect(view.rect, view.pad);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    cam.style.transition = ms && !reduce ? `transform ${ms}ms cubic-bezier(.65,.02,.25,1)` : 'none';
    cam.style.transform = `translate(${f.tx}px,${f.ty}px) scale(${f.s})`;
    if (drift && !reduce) {          // 到位后极慢地推近 2.5%
      const s2 = f.s * 1.025;
      const W = stage.clientWidth, H = stage.clientHeight;
      const tx2 = W / 2 - f.cx * s2, ty2 = H / 2 - f.cy * s2;
      clearTimeout(view.dt);
      view.dt = setTimeout(() => {
        if (state && state.view === view) {
          cam.style.transition = `transform ${DRIFT_MS}ms linear`;
          cam.style.transform = `translate(${tx2}px,${ty2}px) scale(${s2})`;
        }
      }, ms + 30);
    }
  }
  async function camTo(rect, opt = {}) {
    if (state.view) clearTimeout(state.view.dt);
    const view = { rect, pad: opt.pad ?? 18 };
    state.view = view;
    applyCam(view, opt.ms ?? MOVE_MS, opt.drift !== false);
    await sleep(opt.ms ?? MOVE_MS);
  }

  /* ---------- 文字 ---------- */
  function typeInto(box, text) {
    const shown = box.querySelector('.shown'), rest = box.querySelector('.rest');
    const chars = Array.from(text);
    if (!chars.length) {
      shown.textContent = ''; rest.textContent = '';
      box.classList.add('done');
      return Promise.resolve();
    }
    const baseMs = LATIN_TEXT.test(text) ? 5 : 10;
    const totalMs = Math.max(40, Math.min(420, chars.length * baseMs));
    let i = 0, raf = 0, done = false;
    const nowFn = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const t0 = nowFn();
    return new Promise((res) => {
      const render = () => { shown.textContent = chars.slice(0, i).join(''); rest.textContent = chars.slice(i).join(''); };
      const end = () => {
        if (done) return;
        done = true;
        if (raf) cancelAnimationFrame(raf);
        i = chars.length;
        render();
        state && (state.typing = null);
        box.classList.add('done');
        res();
      };
      state.typing = { finish: end };
      const tick = () => {
        if (done) return;
        const elapsed = Math.max(0, nowFn() - t0);
        const target = elapsed >= totalMs ? chars.length : Math.max(2, Math.min(chars.length, Math.floor((elapsed / totalMs) * chars.length) + 2));
        if (target > i) { i = target; render(); }
        if (i >= chars.length) end();
        else raf = requestAnimationFrame(tick);
      };
      i = Math.min(chars.length, 2);
      render();
      if (i >= chars.length) end();
      else raf = requestAnimationFrame(tick);
    });
  }

  function displayText(source,english) {
    const lang=state.opts.lang||'zh';
    if(lang==='en'&&english)return english;
    return window.I18N && window.I18N.lang===lang ? window.I18N.tr(source||'') : (source||'');
  }
  function fallbackWho(cap){
    if(!cap || cap.who==='%by%')return '';
    return displayText(cap.who,cap.whoEn);
  }
  function lineText(line) { return state.opts.text ? state.opts.text(line) : displayText(line[1],line[3]); }
  function lineWho(line) { return state.opts.who ? state.opts.who(line) : displayText(line[0],line[4]); }

  /* MOD19_SEARCH_TRIGGERS_V1_HELPERS_BEGIN */
  /* mod16-restore-talk-comics-v2 */
  /* MOD19_SEARCH_TRIGGERS_V1 */
  const HERO_SPEAKER_MAP = {"kalen": "kalen", "Kalen": "kalen", "卡伦": "kalen", "卡倫": "kalen", "カレン": "kalen", "칼렌": "kalen", "Кален": "kalen", "nova": "nova", "Nova": "nova", "诺娃": "nova", "諾娃": "nova", "ノヴァ": "nova", "노바": "nova", "Нова": "nova", "bran": "bran", "Bran": "bran", "布兰": "bran", "布蘭": "bran", "ブラン": "bran", "브란": "bran", "Бран": "bran", "elin": "elin", "Elin": "elin", "艾琳": "elin", "エリン": "elin", "엘린": "elin", "Элин": "elin", "oss": "oss", "Oss": "oss", "奥斯": "oss", "奧斯": "oss", "オス": "oss", "오스": "oss", "Осс": "oss", "vio": "vio", "Vio": "vio", "维奥": "vio", "維奧": "vio", "ヴィオ": "vio", "비오": "vio", "Вио": "vio", "sita": "sita", "Sita": "sita", "茜塔": "sita", "シータ": "sita", "시타": "sita", "Сита": "sita", "rok": "rok", "Rok": "rok", "洛克": "rok", "ロック": "rok", "록": "rok", "Рок": "rok", "sein": "sein", "Sein": "sein", "赛恩": "sein", "賽恩": "sein", "セイン": "sein", "세인": "sein", "Сейн": "sein", "luna": "luna", "Luna": "luna", "琉娜": "luna", "ルナ": "luna", "루나": "luna", "Луна": "luna", "cass": "cass", "Cass": "cass", "卡修": "cass", "カッシュ": "cass", "카슈": "cass", "Касс": "cass", "rek": "rek", "Rek": "rek", "雷克": "rek", "レック": "rek", "렉": "rek", "Рек": "rek", "lise": "lise", "Lise": "lise", "莉瑟": "lise", "リゼ": "lise", "리제": "lise", "Лиз": "lise", "lan": "lan", "Lan": "lan", "岚": "lan", "嵐": "lan", "ラン": "lan", "란": "lan", "Лан": "lan", "gar": "gar", "Gar": "gar", "加尔": "gar", "加爾": "gar", "ガル": "gar", "가르": "gar", "Гар": "gar", "owen": "owen", "Owen": "owen", "欧文": "owen", "歐文": "owen", "オーウェン": "owen", "오웬": "owen", "Оуэн": "owen", "sophie": "sophie", "Sophie": "sophie", "苏菲": "sophie", "蘇菲": "sophie", "ソフィー": "sophie", "소피": "sophie", "Софи": "sophie", "ivy": "ivy", "Ivy": "ivy", "艾薇": "ivy", "アイヴィー": "ivy", "アイヴィ": "ivy", "아이비": "ivy", "Айви": "ivy", "selene": "selene", "Selene": "selene", "瑟琳": "selene", "セレーネ": "selene", "셀레네": "selene", "Селена": "selene", "balo": "balo", "Balo": "balo", "巴洛": "balo", "バロ": "balo", "발로": "balo", "Бало": "balo", "nock": "nock", "Nock": "nock", "诺克": "nock", "諾克": "nock", "ノック": "nock", "노크": "nock", "Нок": "nock", "leya": "leya", "Leya": "leya", "蕾雅": "leya", "レア": "leya", "레아": "leya", "Лея": "leya", "talia": "talia", "Talia": "talia", "塔莉娅": "talia", "塔莉婭": "talia", "タリア": "talia", "탈리아": "talia", "Талия": "talia", "hilde": "hilde", "Hilde": "hilde", "希尔德": "hilde", "希爾德": "hilde", "ヒルデ": "hilde", "힐데": "hilde", "Хильда": "hilde", "gwen": "gwen", "Gwen": "gwen", "葛温": "gwen", "格温": "gwen", "葛溫": "gwen", "グウェン": "gwen", "그웬": "gwen", "Гвен": "gwen"};
  function resolveSpeakerHeroId(rawWho) {
    if (!rawWho) return '';
    const s = String(rawWho).trim();
    return HERO_SPEAKER_MAP[s] || HERO_SPEAKER_MAP[s.toLowerCase()] || '';
  }
  let _revLang = null, _revMap = null;
  function revLookupZh(s) {
    if (!s || typeof window === 'undefined') return s;
    if (window.I18N && typeof window.I18N.rev === 'function') {
      const r = window.I18N.rev(s);
      if (r) return r;
    }
    if (!window.__I18N_DATA || !window.__I18N_DATA.d) return s;
    const lg = window.__I18N_DATA.lang || '';
    if (_revLang !== lg || !_revMap) {
      _revLang = lg;
      _revMap = new Map();
      const k = window.__I18N_DATA.d.k || [], v = window.__I18N_DATA.d.v || [];
      for (let i = 0; i < k.length && i < v.length; i++) {
        if (typeof v[i] === 'string' && v[i]) _revMap.set(v[i], k[i]);
      }
    }
    return _revMap.get(s) || s;
  }
  function stripLinePrefix(l) {
    const raw = String(l && l[1] != null ? l[1] : '');
    const who = String(l && l[0] != null ? l[0] : '');
    if (who && raw.startsWith(who + '：')) return raw.slice(who.length + 1);
    if (who && raw.startsWith(who + ': ')) return raw.slice(who.length + 2);
    return raw;
  }
  function lineMatchCandidates(l) {
    const raw = String(l && l[1] != null ? l[1] : '');
    const stripped = stripLinePrefix(l);
    const zh1 = revLookupZh(stripped);
    const zh0 = stripped !== raw ? revLookupZh(raw) : zh1;
    const out = [raw];
    if (stripped !== raw) out.push(stripped);
    if (zh1 !== stripped && zh1 !== raw) out.push(zh1);
    if (zh0 !== raw && zh0 !== zh1) out.push(zh0);
    if (l && l[3]) {
      const enRaw = String(l[3]);
      if (enRaw && !out.includes(enRaw)) out.push(enRaw);
    }
    return out;
  }
  function normQuoteStr(s) {
    return String(s || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  }
  function orderedPatternMatch(hay, pat) {
    if (!hay || !pat) return false;
    if (!pat.includes('%s')) return hay.includes(pat);
    const parts = pat.split('%s').filter(Boolean);
    if (!parts.length) return false;
    let totalLen = 0;
    for (const part of parts) totalLen += part.length;
    if (totalLen < 4) return false;
    let pos = 0;
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      const idx = hay.indexOf(part, pos);
      if (idx < 0) return false;
      if (pi > 0 && idx - pos > 28) return false;
      pos = idx + part.length;
    }
    return true;
  }
  function capSpeakerMatches(cap, line) {
    const capHero = resolveSpeakerHeroId(cap && cap.who);
    if (!capHero) return true;
    if (!line) return false;
    const lineHero = resolveSpeakerHeroId(line[0]) || resolveSpeakerHeroId(line[4]);
    if (lineHero) return lineHero === capHero;
    const rawWho = String(line[0] || '').trim();
    if (rawWho && rawWho !== '%by%') return false;
    return true;
  }
  function capMatchesCands(cap, cands) {
    if (cap.match && cands.some((t) => orderedPatternMatch(t, cap.match))) return true;
    const enSources = [];
    if (cap.matchEn) enSources.push(cap.matchEn);
    if (cap.textEn && cap.textEn !== cap.matchEn) enSources.push(cap.textEn);
    for (const src of enSources) {
      const fullEn = normQuoteStr(src);
      const enProbe = fullEn.length > 64 ? fullEn.slice(0, 64) : fullEn;
      if (enProbe.replace(/%s/g, '').trim().length >= 8) {
        if (cands.some((t) => orderedPatternMatch(normQuoteStr(t), enProbe))) return true;
      }
    }
    return false;
  }
  function capMatchesLine(cap, line, cands) {
    if (!capSpeakerMatches(cap, line)) return false;
    return capMatchesCands(cap, cands || lineMatchCandidates(line));
  }
  function extractHeroForSplit(capText, fullLine, cleanFallback) {
    if (!capText || !capText.includes('%s')) return String(capText || '');
    const parts = capText.split('%s');
    const before = parts[0] || '';
    const after = parts[1] || '';
    const raw = String(fullLine || '');
    let start = 0;
    if (before) {
      const bi = raw.indexOf(before);
      if (bi < 0) return cleanFallback || capText.replace(/%s/g, '');
      start = bi + before.length;
    }
    let end = raw.length;
    if (after) {
      const probe = after.slice(0, Math.min(after.length, 12));
      const ai = raw.indexOf(probe, start);
      if (ai >= start) end = ai;
    }
    const captured = raw.slice(start, end).trim();
    if (!captured && cleanFallback) return cleanFallback;
    return before + captured + after;
  }
  function isSplitCandidate(cap, line) {
    if (!cap || !line) return false;
    const stripped = stripLinePrefix(line);
    const zhLine = revLookupZh(stripped);
    const tplZh = cap.splitTpl || cap.text;
    if (tplZh) {
      const subZh = extractHeroForSplit(tplZh, zhLine, cap.text || '');
      if (subZh.length >= 6 && subZh.length + 6 <= zhLine.length) return true;
    }
    const tplEn = cap.splitTplEn || cap.textEn;
    if (tplEn && stripped) {
      const subEn = extractHeroForSplit(tplEn, stripped, cap.textEn || '');
      if (subEn.length >= 12 && subEn.length + 12 <= stripped.length) return true;
    }
    return false;
  }
  function resolveCapOverride(cap, line) {
    if (!cap || !cap.replaces || !cap.text || !line) return line;
    const stripped = stripLinePrefix(line);
    const zhLine = revLookupZh(stripped);
    if (stripped === cap.replaces || zhLine === cap.replaces || String(line[1] || '') === cap.replaces) {
      return [line[0], cap.text, line[2] || 'normal', cap.textEn || '', line[4] || ''];
    }
    return line;
  }
  function sanitizeDisplayCaption(text, cap, line) {
    let out = String(text || '');
    if (out.includes('%s')) {
      if (cap && cap.text && !cap.text.includes('%s') && line) {
        const clean = lineText([line[0], cap.text, line[2] || 'normal', cap.textEn || '', line[4] || '']);
        if (clean && !clean.includes('%s')) out = clean;
      }
      if (out.includes('%s')) out = out.replace(/%s\s*/g, '');
    }
    return out;
  }
  function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function findLine(cap, blockedSet) {
    const L = state.lines;
    if (cap.match || cap.matchEn || cap.textEn) {
      for (let i = 0; i < L.length; i++) {
        if (blockedSet && blockedSet.has(i)) continue;
        if (capMatchesLine(cap, L[i])) return i;
      }
      return -1;
    }
    const idx = Number.isInteger(cap.line) && cap.line < L.length ? cap.line : -1;
    if (idx >= 0 && blockedSet && blockedSet.has(idx)) return -1;
    return idx;
  }
  /* MOD19_SEARCH_TRIGGERS_V1_HELPERS_END */

  async function showCaption(page, cap, idx) {
    const line = state.lines[idx];
    const pageH = (page && page.h) || PAGE_H;
    const displayLine = resolveCapOverride(cap, line);
    let text = lineText(displayLine);
    if (state.opts.lang === "en" && displayLine && displayLine[3] && text === displayLine[1]) text = displayLine[3];
    text = sanitizeDisplayCaption(text, cap, displayLine);
    const kind = cap.kind || 'narr';
    // 画格放大后，页面坐标里的字如果小于 15px（竖屏手机），改成贴在屏幕底部的字幕
    const s = state.view ? fitRect(state.view.rect, state.view.pad).s : 1;
    const screen = (cap.fontSize || 33) * s < 15;
    const box = el('div', `cm-cap ${kind}${latin() ? ' latin' : ''}${screen ? ' screen' : ''}`, screen ? root : page.node);
    if (screen) page.screenCaps.push(box);
    else {
      const [x, y, w] = latin() && cap.boxEn ? cap.boxEn : cap.box;
      box.style.left = x + 'px'; box.style.width = w + 'px';
      if (cap.anchor === 'bottom') { box.style.top = 'auto'; box.style.bottom = (pageH - y) + 'px'; }   // y 是框底边
      else box.style.top = y + 'px';
      if (cap.fontSize) box.style.fontSize = cap.fontSize + 'px';
    }
    if (kind !== 'narr') { const who = el('span', 'who', box); const rawWho = lineWho(line); who.textContent = rawWho === '%by%' ? fallbackWho(cap) : rawWho; }
    el('span', 'shown', box); el('span', 'rest', box); const nx = el('span', 'nx', box); nx.textContent = '▼';
    requestAnimationFrame(() => box.classList.add('show'));
    live.textContent = (kind !== 'narr' ? lineWho(line) + ': ' : '') + text;
    await typeInto(box, text);
    if (state.skipped) throw SKIP;
    const n = Array.from(text).length;
    await waitTap(850 + n * (latin() ? 18 : 36));
  }

  /* ---------- 章名海报 ---------- */
  async function titleCard(t) {
    const wrap = el('div', 'cm-title', stage);
    const img = el('img', '', wrap); img.alt = ''; img.src = (state.opts.base || '') + t.image;
    await img.decode().catch(() => {});
    const shade = el('div', 'shade', wrap);
    const side = t.align === 'left' ? 'left' : 'right';
    shade.style.background = side === 'right'
      ? 'linear-gradient(250deg, rgba(8,12,26,.72) 0%, rgba(8,12,26,.25) 38%, rgba(8,12,26,0) 60%), linear-gradient(0deg, rgba(8,12,26,.55), rgba(8,12,26,0) 30%)'
      : 'linear-gradient(110deg, rgba(8,12,26,.72) 0%, rgba(8,12,26,.25) 38%, rgba(8,12,26,0) 60%), linear-gradient(0deg, rgba(8,12,26,.55), rgba(8,12,26,0) 30%)';
    const txt = el('div', 'txt ' + side, wrap);
    const k = el('div', 'cm-kicker', txt); k.textContent = t.kicker || '';
    const nm = el('div', 'cm-name', txt);
    if (latin()) {                          // 西文按词出现、按词换行
      txt.classList.add('latin');
      (t.name || '').split(/\s+/).forEach((w, i) => {
        if (i) nm.appendChild(document.createTextNode(' '));
        const s = el('span', '', nm); s.textContent = w; s.style.transitionDelay = (0.10 + i * 0.05) + 's';
      });
    } else {
      Array.from(t.name || '').forEach((ch, i) => { const s = el('span', '', nm); s.textContent = ch; s.style.transitionDelay = (0.08 + i * 0.03) + 's'; });
    }
    el('div', 'cm-rule', txt);
    const en = el('div', 'cm-en', txt); en.textContent = t.en || '';
    prog.textContent = '';
    requestAnimationFrame(() => requestAnimationFrame(() => wrap.classList.add('show')));
    try {
      await new Promise((res, rej) => {        // 停留 t.hold 毫秒，点击可提前
        const timer = setTimeout(done, t.hold || 3200);
        const k = { cancel: () => { clearTimeout(timer); state.hold = null; rej(SKIP); } };
        function done() { clearTimeout(timer); state.hold = null; state.pending.delete(k); res(); }
        state.pending.add(k); state.hold = done;
      });
      await whiteFlash(() => { releaseImg(img); wrap.remove(); });
    } finally {
      if (wrap.isConnected) { releaseImg(img); wrap.remove(); }
      else releaseImg(img);
    }
  }

  function animDone(anim, fallbackMs) {
    if (anim && anim.finished && typeof anim.finished.then === 'function') return anim.finished.catch(() => {});
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; res(); } };
      if (anim) { anim.onfinish = fin; anim.oncancel = fin; }
      setTimeout(fin, (fallbackMs || 300) + 40);
    });
  }
  async function whiteFlash(atPeak) {
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || !flash.animate) { atPeak && atPeak(); return; }
    const a1 = flash.animate([{ opacity: 0 }, { opacity: .92 }], { duration: 110, fill: 'forwards' });
    await animDone(a1, 110);
    atPeak && atPeak();
    const a2 = flash.animate([{ opacity: .92 }, { opacity: 0 }], { duration: 420, easing: 'ease-out', fill: 'forwards' });
    animDone(a2, 420).then(() => { flash.style.opacity = '0'; a1.cancel(); a2.cancel(); });
  }

  /* ---------- 漫画页 ---------- */
  function buildPage(p) {
    const pw = p.w || PAGE_W, ph = p.h || PAGE_H;
    const node = el('div', 'cm-page', cam);
    node.style.width = pw + 'px'; node.style.height = ph + 'px';
    const img = el('img', '', node); img.alt = ''; img.src = (state.opts.base || '') + p.image;
    const shades = p.panels.map((pn) => {
      const s = el('div', 'cm-shade', node);
      const [x, y, w, h] = pn.rect; Object.assign(s.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
      return s;
    });
    const ovls = p.panels.map((pn) => (pn.overlays || []).map((o) => {
      const d = el('div', 'cm-ovl ' + (o.cls || 'ink'), node);
      d.textContent = state.opts.ovl ? state.opts.ovl(o) : displayText(o.text,o.en);
      Object.assign(d.style, { left: o.x + 'px', top: o.y + 'px', fontSize: (latin() && o.enSize ? o.enSize : o.size) + 'px', transform: `rotate(${o.rotate || 0}deg)`, letterSpacing: (o.spacing ?? 0.1) + 'em' });
      if (o.w) Object.assign(d.style, { width: o.w + 'px', textAlign: 'center' });
      if (o.vertical && !latin()) d.style.writingMode = 'vertical-rl';
      if (o.w) d.dataset.fit = String(o.w);      // 译文比原文长时，加载后按宽度缩小字号
      return d;
    }));
    requestAnimationFrame(() => node.querySelectorAll('.cm-ovl[data-fit]').forEach((d) => {
      const w = +d.dataset.fit, fs = parseFloat(d.style.fontSize) || 30;
      if (d.scrollWidth > w) d.style.fontSize = Math.max(12, Math.floor(fs * w / d.scrollWidth)) + 'px';
    }));
    return { node, img, shades, ovls, screenCaps: [], w: pw, h: ph };
  }
  function clearScreenCaps(page) { page.screenCaps.forEach((b) => b.remove()); page.screenCaps.length = 0; }
  function focusPanel(page, i) {
    clearScreenCaps(page);
    page.shades.forEach((s, j) => s.classList.toggle('dim', i >= 0 && j !== i));
    page.ovls.forEach((list, j) => list.forEach((d) => d.classList.toggle('show', i < 0 ? true : j === i)));
  }

  // 返回 false 表示这页图片加载失败，台词由调用方交回文字对话
  async function playPage(p, pageNo, pageCount, idxs) {
    const page = buildPage(p);
    try {
    await page.img.decode().catch(() => {});
    if (!page.img.naturalWidth) { releaseImg(page.img); page.node.remove(); return false; }
    const whole = [0, 0, p.w || page.img.naturalWidth || PAGE_W, p.h || page.img.naturalHeight || PAGE_H];
    state.view = { rect: whole, pad: 28 }; applyCam(state.view, 0, false);   // 入场：整页亮相
    cam.style.transition = 'none';
    requestAnimationFrame(() => page.node.classList.add('on'));
    const pre = state.opts.label ? state.opts.label(p) : '';
    prog.textContent = `${pre ? pre + '　' : ''}${pageNo}/${pageCount}`;
    await sleep(p.overviewMs ?? 900);
    let c = 0;
    for (let i = 0; i < p.panels.length; i++) {
      const pn = p.panels[i];
      focusPanel(page, i);
      const pad = pn.pad ?? 14;
      const r = pn.view || [pn.rect[0] - pad, pn.rect[1] - pad, pn.rect[2] + pad * 2, pn.rect[3] + pad * 2];
      await camTo(r, { pad: 8 });
      for (const cap of pn.caps || []) { await showCaption(page, cap, idxs[c]); c++; }
      if (!(pn.caps || []).length) await waitTap(2200);
    }
    focusPanel(page, -1);                     // 收尾：拉回整页看一眼
    await camTo(whole, { pad: 28, ms: 800, drift: false });
    await sleep(p.outroMs ?? 1100);
    page.node.classList.remove('on');
    await sleep(450);
    clearScreenCaps(page);
    releaseImg(page.img);
    page.node.remove();
    return true;
    } finally {
      clearScreenCaps(page);
      if (page.node.isConnected) { releaseImg(page.img); page.node.remove(); }
      else releaseImg(page.img);
    }
  }

  /* MOD17_FULLSCREEN_COMICS_V1_BEGIN */
  const MOD17_CROSSFADE_MS = 150;
  const MOD17_BOSS_ZOOM_MS = 5500;
  const MOD17_STORY_ZOOM_MS = 6000;
  const MOD17_SAFETY_SCALE = 1.006;
  const MOD17_CONTAIN_AR_RATIO = 0.72;
  const MOD17_CONTAIN_H_FRAC = 0.80;

  let fsViewport = null;
  let bgBlurEl = null;
  let vignetteEl = null;

  function ensureMod17Dom() {
    if (!fsViewport) {
      fsViewport = el('div', 'cm-fs-viewport', stage);
      stage.insertBefore(fsViewport, cam);
    }
    if (!vignetteEl) {
      vignetteEl = el('div', 'cm-vignette', root);
      root.insertBefore(vignetteEl, flash);
    }
  }

  function ensureBgBlur(imgSrc) {
    ensureMod17Dom();
    if (!bgBlurEl || !bgBlurEl.isConnected) {
      bgBlurEl = document.createElement('img');
      bgBlurEl.className = 'cm-bg-blur';
      bgBlurEl.alt = '';
      bgBlurEl.decoding = 'async';
      fsViewport.insertBefore(bgBlurEl, fsViewport.firstChild);
    }
    if (imgSrc && bgBlurEl.getAttribute('src') !== imgSrc) {
      bgBlurEl.src = imgSrc;
    }
    return bgBlurEl;
  }

  function hideBgBlur() {
    if (bgBlurEl) bgBlurEl.classList.remove('on');
  }

  function releaseBgBlur() {
    if (bgBlurEl) {
      bgBlurEl.classList.remove('on');
      releaseImg(bgBlurEl);
      if (bgBlurEl.parentNode) bgBlurEl.parentNode.removeChild(bgBlurEl);
      bgBlurEl = null;
    }
  }

  function isBossComic(entry, page) {
    const k = String((entry && entry.key) || '');
    const pid = String((page && (page.id || page.image)) || '');
    return /boss/i.test(k) || /boss/i.test(pid);
  }

  function panelCrop(pn, pw, ph) {
    const effW = pw || PAGE_W;
    const effH = ph || PAGE_H;
    if (pn && Array.isArray(pn.crop) && pn.crop.length === 4) return pn.crop;
    if (pn && Array.isArray(pn.rect) && pn.rect.length === 4) {
      const r = pn.rect;
      return [r[0] + 6, r[1] + 6, Math.max(120, r[2] - 12), Math.max(120, r[3] - 12)];
    }
    return [0, 0, effW, effH];
  }

  function panelFocal(pn, panelCount, boss) {
    if (pn && Array.isArray(pn.focal) && pn.focal.length >= 3) {
      return { fx: pn.focal[0], fy0: pn.focal[1], fy1: pn.focal[2], zoomTo: pn.zoomTo || (boss ? 1.12 : 1.055) };
    }
    const fy = panelCount === 1 ? (boss ? 0.34 : 0.44) : 0.46;
    return { fx: 0.5, fy0: boss ? Math.min(0.60, fy + 0.03) : fy, fy1: fy, zoomTo: boss ? 1.12 : 1.055 };
  }

  function clampNum(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  // Aspect-aware transform: borderless cover on landscape/tablet/desktop;
  // cinema contain (top 80% above .cm-cap.fs) on narrow portrait phones viewing wide panels.
  function computePanelTransform(crop, fx, fy, zoomMult, W, H) {
    const [cx, cy, cw, ch] = crop;
    const safeW = Math.max(1, W);
    const safeH = Math.max(1, H);
    const viewAR = safeW / safeH;
    const imgAR = cw / Math.max(1, ch);
    if (viewAR < imgAR * MOD17_CONTAIN_AR_RATIO) {
      const availH = safeH * MOD17_CONTAIN_H_FRAC;
      const sBase = Math.min(safeW / cw, availH / ch);
      const s = sBase * zoomMult;
      const tx = safeW / 2 - (cx + cw / 2) * s;
      const ty = availH / 2 - (cy + ch / 2) * s;
      return { s, tx, ty, contain: true, css: `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(5)})` };
    }
    const sBase = Math.max(safeW / cw, safeH / ch) * MOD17_SAFETY_SCALE;
    const s = sBase * zoomMult;
    const px = cx + cw * fx;
    const py = cy + ch * fy;
    const txMin = safeW - (cx + cw) * s;
    const txMax = -cx * s;
    const tyMin = safeH - (cy + ch) * s;
    const tyMax = -cy * s;
    const tx = clampNum(safeW / 2 - px * s, txMin, txMax);
    const ty = clampNum(safeH / 2 - py * s, tyMin, tyMax);
    return { s, tx, ty, contain: false, css: `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(5)})` };
  }

  function computeCoverTransform(crop, fx, fy, zoomMult, W, H) {
    return computePanelTransform(crop, fx, fy, zoomMult, W, H);
  }

  function cancelNodeAnims(node) {
    if (!node) return;
    try {
      if (node.getAnimations) node.getAnimations().forEach((a) => a.cancel());
      if (node.querySelectorAll) node.querySelectorAll('*').forEach((ch) => { if (ch.getAnimations) ch.getAnimations().forEach((a) => a.cancel()); });
    } catch (_) {}
  }

  function cleanupMod17Stage() {
    releaseBgBlur();
    if (fsViewport) {
      cancelNodeAnims(fsViewport);
      releaseAllImgs(fsViewport);
      fsViewport.innerHTML = '';
    }
    if (vignetteEl) {
      vignetteEl.classList.remove('on', 'boss');
    }
    if (root) {
      root.classList.remove('boss-mode');
      root.removeAttribute('data-mod17-mode');
      root.querySelectorAll('.cm-cap.fs').forEach((b) => b.remove());
    }
  }

  function applyActiveMod17Resize() {
    if (!state || !state.mod17) return;
    const m = state.mod17;
    const W = stage.clientWidth || window.innerWidth;
    const H = stage.clientHeight || window.innerHeight;
    if (m.mode === 'portrait-stack' && m.stackEl) {
      hideBgBlur();
      const sBase = Math.max(W / m.stackW, H / m.stackH) * MOD17_SAFETY_SCALE;
      const s = sBase * (m.lastZoom || 1.0);
      const tx = clampNum(W / 2 - (m.stackW * 0.5) * s, W - m.stackW * s, 0);
      const ty = clampNum(H / 2 - (m.focusY || m.stackH * 0.5) * s, H - m.stackH * s, 0);
      cancelNodeAnims(m.stackEl);
      m.stackEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(5)})`;
    } else if (m.layerEl && m.crop) {
      const probeT = computePanelTransform(m.crop, m.fx, m.fy1, 1.0, W, H);
      const t = probeT.contain ? probeT : computePanelTransform(m.crop, m.fx, m.fy1, m.lastZoom || 1.0, W, H);
      m.contain = !!t.contain;
      m.layerEl.classList.toggle('contain', !!t.contain);
      if (t.contain && m.imgSrc) {
        const bg = ensureBgBlur(m.imgSrc);
        bg.classList.add('on');
      } else {
        hideBgBlur();
      }
      cancelNodeAnims(m.layerEl);
      m.layerEl.style.transform = t.css;
    }
  }

  function buildPanelLayer(p, pn, imgSrc, pageW, pageH) {
    const pw = pageW || (p && p.w) || PAGE_W;
    const ph = pageH || (p && p.h) || PAGE_H;
    const crop = panelCrop(pn, pw, ph);
    const [cx, cy, cw, ch] = crop;
    const layer = el('div', 'cm-layer', fsViewport);
    layer.dataset.crop = crop.join(',');
    layer.style.width = pw + 'px';
    layer.style.height = ph + 'px';
    const img = el('img', '', layer);
    img.alt = '';
    img.decoding = 'async';
    img.src = imgSrc;
    if (cx === 0 && cy === 0 && cw === pw && ch === ph) {
      layer.style.clipPath = 'none';
    } else {
      const topClip = cy;
      const rightClip = Math.max(0, pw - (cx + cw));
      const bottomClip = Math.max(0, ph - (cy + ch));
      const leftClip = cx;
      layer.style.clipPath = `inset(${topClip}px ${rightClip}px ${bottomClip}px ${leftClip}px)`;
    }

    const ovls = (pn.overlays || []).map((o) => {
      const d = el('div', 'cm-ovl ' + (o.cls || 'ink'), layer);
      d.textContent = state.opts.ovl ? state.opts.ovl(o) : displayText(o.text,o.en);
      Object.assign(d.style, {
        left: o.x + 'px',
        top: o.y + 'px',
        fontSize: (latin() && o.enSize ? o.enSize : o.size) + 'px',
        transform: `rotate(${o.rotate || 0}deg)`,
        letterSpacing: (o.spacing ?? 0.1) + 'em',
      });
      if (o.w) Object.assign(d.style, { width: o.w + 'px', textAlign: 'center' });
      if (o.vertical && !latin()) d.style.writingMode = 'vertical-rl';
      if (o.w) d.dataset.fit = String(o.w);
      return d;
    });
    if (ovls.length) {
      requestAnimationFrame(() => layer.querySelectorAll('.cm-ovl[data-fit]').forEach((d) => {
        const w = +d.dataset.fit, fs = parseFloat(d.style.fontSize) || 30;
        if (d.scrollWidth > w) d.style.fontSize = Math.max(12, Math.floor(fs * w / d.scrollWidth)) + 'px';
      }));
    }
    return { layer, img, crop, ovls, pw, ph };
  }

  function buildPortraitStack(p, imgSrc, pageW, pageH) {
    const pw = pageW || (p && p.w) || PAGE_W;
    const ph = pageH || (p && p.h) || PAGE_H;
    const crops = p.panels.map((pn) => panelCrop(pn, pw, ph));
    const gap = 2;
    const stackW = Math.max(...crops.map((c) => c[2]));
    let curY = 0;
    const offsets = [];
    const stack = el('div', 'cm-pstack', fsViewport);
    const cells = [];
    const imgs = [];
    const ovls = [];
    for (let i = 0; i < p.panels.length; i++) {
      const pn = p.panels[i];
      const [cx, cy, cw, ch] = crops[i];
      const cell = el('div', 'cm-pcell', stack);
      Object.assign(cell.style, { left: '0px', top: curY + 'px', width: stackW + 'px', height: ch + 'px' });
      const img = el('img', '', cell);
      img.alt = '';
      img.decoding = 'async';
      img.src = imgSrc;
      const scaleX = stackW / cw;
      Object.assign(img.style, {
        width: (pw * scaleX).toFixed(2) + 'px',
        height: (ph * scaleX).toFixed(2) + 'px',
        left: (-cx * scaleX).toFixed(2) + 'px',
        top: (-cy * scaleX).toFixed(2) + 'px',
      });
      const cellOvls = (pn.overlays || []).map((o) => {
        const d = el('div', 'cm-ovl ' + (o.cls || 'ink'), cell);
        d.textContent = state.opts.ovl ? state.opts.ovl(o) : displayText(o.text,o.en);
        Object.assign(d.style, {
          left: ((o.x - cx) * scaleX) + 'px',
          top: ((o.y - cy) * scaleX) + 'px',
          fontSize: ((latin() && o.enSize ? o.enSize : o.size) * scaleX) + 'px',
          transform: `rotate(${o.rotate || 0}deg)`,
          letterSpacing: (o.spacing ?? 0.1) + 'em',
        });
        if (o.w) Object.assign(d.style, { width: (o.w * scaleX) + 'px', textAlign: 'center' });
        if (o.vertical && !latin()) d.style.writingMode = 'vertical-rl';
        return d;
      });
      el('div', 'cm-pdim', cell);
      offsets.push({ y: curY, h: ch });
      curY += ch + gap;
      cells.push(cell);
      imgs.push(img);
      ovls.push(cellOvls);
    }
    const stackH = Math.max(1, curY - gap);
    Object.assign(stack.style, { width: stackW + 'px', height: stackH + 'px' });
    return { stack, cells, imgs, ovls, stackW, stackH, offsets };
  }

  function clearFsCaps(holder) {
    if (!holder) return;
    holder.forEach((b) => b.remove());
    holder.length = 0;
  }

  function resolveActorPlaceholder(text, origLines) {
    let out = String(text || '');
    if (!out.includes('【行动者】')) return out;
    if (Array.isArray(origLines) && origLines.length) {
      const marker = '【行动者】';
      const pos = out.indexOf(marker);
      const before = out.slice(0, pos);
      const after = out.slice(pos + marker.length);
      for (let i = 0; i < origLines.length; i++) {
        const raw = String((origLines[i] && origLines[i][1]) || '');
        if (!raw) continue;
        if (before && !raw.includes(before)) continue;
        const start = before ? raw.indexOf(before) + before.length : 0;
        const anchor = after.slice(0, Math.min(after.length, 6));
        const end = anchor ? raw.indexOf(anchor, start) : -1;
        if (end > start && end - start <= 16) {
          const actor = raw.slice(start, end).trim();
          if (actor && actor !== '行动者') return out.split(marker).join(actor);
        }
      }
    }
    return out.split('【行动者】').join('');
  }

  /* MOD19_SEARCH_TRIGGERS_V1_CAPTION_BEGIN */
  async function showFsCaption(activeCaps, cap, idx, isSplit) {
    clearFsCaps(activeCaps);
    const line = state.lines[idx];
    let displayLine = resolveCapOverride(cap, line);
    if (isSplit && cap && (cap.splitTpl || cap.text || cap.splitTplEn || cap.textEn) && line) {
      const stripped = stripLinePrefix(line);
      const zhLine = revLookupZh(stripped);
      const tplZh = cap.splitTpl || cap.text;
      const subZh = tplZh ? extractHeroForSplit(tplZh, zhLine, cap.text || '') : zhLine;
      const rawEn = String(line[3] ? line[3] : stripped);
      const tplEn = cap.splitTplEn || cap.textEn;
      const subEn = tplEn ? extractHeroForSplit(tplEn, rawEn, cap.textEn || '') : '';
      displayLine = [line[0], subZh, line[2] || 'normal', subEn, line[4] || ''];
    }
    let text = lineText(displayLine);
    if (state.opts.lang === "en" && displayLine && displayLine[3] && text === displayLine[1]) {
      text = displayLine[3];
    }
    text = sanitizeDisplayCaption(text, cap, displayLine);
    text = resolveActorPlaceholder(text, state.origLines);
    const kind = (cap && cap.kind) || 'narr';
    const box = el('div', `cm-cap fs ${kind}${latin() ? ' latin' : ''}`, root);
    activeCaps.push(box);
    let dispWho = '';
    if (kind !== 'narr') {
      const rawWho = lineWho(line);
      dispWho = (rawWho === '%by%' || rawWho === '【行动者】') ? fallbackWho(cap) : rawWho;
      if (dispWho) {
        const who = el('span', 'who', box);
        who.textContent = dispWho;
      }
    }
    const body = el('span', 'cap-body', box);
    el('span', 'shown', body);
    el('span', 'rest', body);
    const nx = el('span', 'nx', box);
    nx.textContent = '▼';
    requestAnimationFrame(() => box.classList.add('show'));
    live.textContent = (kind !== 'narr' && dispWho ? dispWho + ': ' : '') + text;
    await typeInto(box, text);
    if (state.skipped) throw SKIP;
    const n = Array.from(text).length;
    await waitTap(850 + n * (latin() ? 18 : 36));
  }
  /* MOD19_SEARCH_TRIGGERS_V1_CAPTION_END */

  function isNarratorLine(line) {
    if (!line) return true;
    const w = String(line[0] || '').trim();
    return !w || w === '旁白' || w === 'Narrator';
  }

  async function playPageMod17(entry, p, pageNo, pageCount, idxs, used, consumed, hand, splitFlags) {
    ensureMod17Dom();
    const imgSrc = (state.opts.base || '') + p.image;
    // Decode once before presenting so naturalWidth/naturalHeight are known and frame 0 is instantaneous
    const probe = new Image();
    probe.decoding = 'async';
    probe.src = imgSrc;
    await probe.decode().catch(() => {});
    if (!probe.naturalWidth) {
      releaseImg(probe);
      return false;
    }
    const hasExplicitGeom = (p.panels || []).some((pn) => (Array.isArray(pn.crop) && pn.crop.length === 4) || (Array.isArray(pn.rect) && pn.rect.length === 4));
    const pw = hasExplicitGeom ? (p.w || probe.naturalWidth || PAGE_W) : (probe.naturalWidth || p.w || PAGE_W);
    const ph = hasExplicitGeom ? (p.h || probe.naturalHeight || PAGE_H) : (probe.naturalHeight || p.h || PAGE_H);
    releaseImg(probe);

    const boss = isBossComic(entry, p);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const W = stage.clientWidth || window.innerWidth;
    const H = stage.clientHeight || window.innerHeight;
    const isPortraitMulti = (W < H * 0.85) && (p.panels.length >= 2);

    root.classList.toggle('boss-mode', boss);
    root.dataset.mod17Mode = boss ? 'boss' : (isPortraitMulti ? 'portrait-stack' : (p.panels.length >= 2 ? 'multi-panel' : 'single-panel'));
    vignetteEl.classList.toggle('boss', boss);
    requestAnimationFrame(() => vignetteEl.classList.add('on'));

    const pre = state.opts.label ? state.opts.label(p) : '';
    const activeCaps = [];
    let activeLayerObj = null;
    let pStackObj = null;

    const updateProg = (panelIdx) => {
      prog.textContent = '';
    };

    const flushMidPageGaps = async (fromIdx, toIdx) => {
      if (toIdx <= fromIdx) return;
      const nonNarr = [];
      for (let j = fromIdx; j < toIdx && j < state.lines.length; j++) {
        if (used.has(j) || consumed.has(j)) continue;
        if (isNarratorLine(state.lines[j])) {
          if (nonNarr.length) {
            clearFsCaps(activeCaps);
            await hand(nonNarr.splice(0, nonNarr.length));
          }
          consumed.add(j);
          await showFsCaption(activeCaps, { kind: 'narr' }, j);
        } else {
          consumed.add(j);
          nonNarr.push(state.lines[j]);
        }
      }
      if (nonNarr.length) {
        clearFsCaps(activeCaps);
        await hand(nonNarr);
      }
    };

    try {
      let c = 0;
      if (isPortraitMulti) {
        hideBgBlur();
        pStackObj = buildPortraitStack(p, imgSrc, pw, ph);
        await Promise.all(pStackObj.imgs.map((im) => im.decode().catch(() => {})));
        const sBase = Math.max(W / pStackObj.stackW, H / pStackObj.stackH) * MOD17_SAFETY_SCALE;
        const firstFocusY = pStackObj.offsets[0].y + pStackObj.offsets[0].h * 0.5;
        const tInit = {
          s: sBase,
          tx: clampNum(W / 2 - (pStackObj.stackW * 0.5) * sBase, W - pStackObj.stackW * sBase, 0),
          ty: clampNum(H / 2 - firstFocusY * sBase, H - pStackObj.stackH * sBase, 0),
        };
        pStackObj.stack.style.transform = `translate3d(${tInit.tx.toFixed(2)}px, ${tInit.ty.toFixed(2)}px, 0) scale(${tInit.s.toFixed(5)})`;
        pStackObj.stack.style.transition = reduce ? 'none' : 'opacity 280ms ease';
        requestAnimationFrame(() => pStackObj.stack.classList.add('on'));
        state.mod17 = { mode: 'portrait-stack', stackEl: pStackObj.stack, stackW: pStackObj.stackW, stackH: pStackObj.stackH, pw, ph, focusY: firstFocusY, lastZoom: 1.0 };
        await sleep(reduce ? 40 : 280);

        for (let i = 0; i < p.panels.length; i++) {
          const pn = p.panels[i];
          updateProg(i);
          pStackObj.cells.forEach((cell, j) => cell.classList.toggle('dim', j !== i));
          pStackObj.ovls.forEach((list, j) => list.forEach((d) => d.classList.toggle('show', j === i)));
          const off = pStackObj.offsets[i];
          const fY = off.y + off.h * 0.5;
          const Wc = stage.clientWidth || window.innerWidth;
          const Hc = stage.clientHeight || window.innerHeight;
          const sb = Math.max(Wc / pStackObj.stackW, Hc / pStackObj.stackH) * MOD17_SAFETY_SCALE;
          const s1 = sb * 1.04;
          const tx0 = clampNum(Wc / 2 - pStackObj.stackW * 0.5 * sb, Wc - pStackObj.stackW * sb, 0);
          const ty0 = clampNum(Hc / 2 - fY * sb, Hc - pStackObj.stackH * sb, 0);
          const tx1 = clampNum(Wc / 2 - pStackObj.stackW * 0.5 * s1, Wc - pStackObj.stackW * s1, 0);
          const ty1 = clampNum(Hc / 2 - fY * s1, Hc - pStackObj.stackH * s1, 0);
          state.mod17.focusY = fY;
          state.mod17.lastZoom = 1.04;
          cancelNodeAnims(pStackObj.stack);
          if (!reduce && pStackObj.stack.animate) {
            pStackObj.stack.animate([
              { transform: `translate3d(${tx0.toFixed(2)}px, ${ty0.toFixed(2)}px, 0) scale(${sb.toFixed(5)})` },
              { transform: `translate3d(${tx1.toFixed(2)}px, ${ty1.toFixed(2)}px, 0) scale(${s1.toFixed(5)})` },
            ], { duration: MOD17_STORY_ZOOM_MS, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' });
          } else {
            pStackObj.stack.style.transform = `translate3d(${tx0.toFixed(2)}px, ${ty0.toFixed(2)}px, 0) scale(${sb.toFixed(5)})`;
          }
          for (const cap of pn.caps || []) {
            const curLineIdx = idxs[c];
            consumed.add(curLineIdx);
            await showFsCaption(activeCaps, cap, curLineIdx, !!(splitFlags && splitFlags[c]));
            c++;
            if (c < idxs.length) await flushMidPageGaps(curLineIdx + 1, idxs[c]);
          }
          if (!(pn.caps || []).length) await waitTap(2200);
        }
      } else {
        // Landscape borderless cover OR portrait narrow-phone cinema contain + blurred ambient backdrop
        for (let i = 0; i < p.panels.length; i++) {
          const pn = p.panels[i];
          updateProg(i);
          const Wc = stage.clientWidth || window.innerWidth;
          const Hc = stage.clientHeight || window.innerHeight;
          const nextObj = buildPanelLayer(p, pn, imgSrc, pw, ph);
          if (i > 0) await nextObj.img.decode().catch(() => {});
          const foc = panelFocal(pn, p.panels.length, boss);
          const t0 = computePanelTransform(nextObj.crop, foc.fx, foc.fy0, 1.0, Wc, Hc);
          const zoomEnd = (reduce || t0.contain) ? 1.0 : foc.zoomTo;
          const t1 = computePanelTransform(nextObj.crop, foc.fx, foc.fy1, zoomEnd, Wc, Hc);

          nextObj.layer.classList.toggle('contain', !!t0.contain);
          if (t0.contain) {
            const bg = ensureBgBlur(imgSrc);
            bg.classList.add('on');
            root.dataset.mod17Mode = boss ? 'boss-contain' : 'cinema-contain';
          } else {
            hideBgBlur();
            root.dataset.mod17Mode = boss ? 'boss' : (p.panels.length >= 2 ? 'multi-panel' : 'single-panel');
          }

          nextObj.layer.style.transform = t0.css;
          const fadeMs = reduce ? 0 : 150;
          nextObj.layer.style.transition = fadeMs ? `opacity ${fadeMs}ms cubic-bezier(0.22, 1, 0.36, 1)` : 'none';
          // Force initial paint at t0 / opacity 0 before launching fade + GPU zoom animation
          void nextObj.layer.offsetWidth;
          nextObj.layer.classList.add('on');
          nextObj.ovls.forEach((d) => d.classList.add('show'));

          if (!reduce && !t0.contain && nextObj.layer.animate) {
            const zoomMs = boss ? MOD17_BOSS_ZOOM_MS : MOD17_STORY_ZOOM_MS;
            const easing = boss ? 'cubic-bezier(0.16, 1, 0.30, 1)' : 'cubic-bezier(0.22, 0.61, 0.36, 1)';
            nextObj.layer.animate([
              { transform: t0.css },
              { transform: t1.css },
            ], { duration: zoomMs, easing, fill: 'forwards' });
          }

          const prevObj = activeLayerObj;
          activeLayerObj = nextObj;
          state.mod17 = {
            mode: boss ? 'boss' : (t0.contain ? 'cinema-contain' : 'panel'),
            layerEl: nextObj.layer,
            crop: nextObj.crop,
            pw,
            ph,
            imgSrc,
            contain: !!t0.contain,
            fx: foc.fx,
            fy0: foc.fy0,
            fy1: foc.fy1,
            lastZoom: zoomEnd,
          };

          if (fadeMs > 0) await sleep(fadeMs);
          if (prevObj) {
            cancelNodeAnims(prevObj.layer);
            releaseImg(prevObj.img);
            prevObj.layer.remove();
          }

          for (const cap of pn.caps || []) {
            const curLineIdx = idxs[c];
            consumed.add(curLineIdx);
            await showFsCaption(activeCaps, cap, curLineIdx, !!(splitFlags && splitFlags[c]));
            c++;
            if (c < idxs.length) await flushMidPageGaps(curLineIdx + 1, idxs[c]);
          }
          if (!(pn.caps || []).length) await waitTap(2200);
        }
      }

      // Clean direct fade-out (NEVER pull back to vertical white-bordered full page!)
      clearFsCaps(activeCaps);
      if (activeLayerObj) {
        activeLayerObj.layer.style.transition = reduce ? 'none' : 'opacity 260ms ease';
        activeLayerObj.layer.classList.remove('on');
      }
      if (pStackObj) {
        pStackObj.stack.style.transition = reduce ? 'none' : 'opacity 260ms ease';
        pStackObj.stack.classList.remove('on');
      }
      hideBgBlur();
      if (!reduce) await sleep(260);
      return true;
    } finally {
      clearFsCaps(activeCaps);
      if (activeLayerObj) {
        cancelNodeAnims(activeLayerObj.layer);
        releaseImg(activeLayerObj.img);
        activeLayerObj.layer.remove();
        activeLayerObj = null;
      }
      if (pStackObj) {
        cancelNodeAnims(pStackObj.stack);
        pStackObj.imgs.forEach(releaseImg);
        pStackObj.stack.remove();
        pStackObj = null;
      }
      hideBgBlur();
      if (state) state.mod17 = null;
    }
  }
  /* MOD17_FULLSCREEN_COMICS_V1_END */

  /* ---------- 入口 ---------- */
  async function play(entry, opts = {}) {
    build();
    const useOwnScript = !!(entry && entry.v5 && opts.matchGameLines !== true);
    const origLines = opts.lines || null;
    const lines = (useOwnScript || !opts.lines)
      ? (entry.pages || []).flatMap((p) => (p.panels || []).flatMap((pn) =>
          (pn.caps || []).map((c) => [c.who || '旁白', c.text || '', 'normal', c.textEn || '', c.whoEn || ''])))
      : opts.lines;
    state = { opts, lines, origLines, useOwnScript, pending: new Set(), auto: !!opts.auto, skipped: false, typing: null, tap: null, hold: null, view: null };
    const L = opts.labels || {};
    btnAuto.textContent = L.auto || 'Auto';
    btnSkip.textContent = L.skip || 'Skip ▶▶';
    root.setAttribute('aria-label', L.aria || 'Comic');
    btnAuto.classList.toggle('on', state.auto);
    root.dataset.lang = opts.lang || 'zh';
    root.dataset.script = opts.script || 'cjk';
    cam.innerHTML = ''; prog.textContent = '';
    root.querySelectorAll('.cm-cap.screen,.cm-cap.fs').forEach((b) => b.remove());
    cleanupMod17Stage();
    root.classList.remove('gone');
    requestAnimationFrame(() => root.classList.add('on'));

    /* MOD19_SEARCH_TRIGGERS_V1_PLAN_BEGIN */
    // Mod 19: per-panel conditional filtering + split-caption sharing + chronological *-altNN inline splicing
    const used = new Set();
    const fullyUsed = new Set();
    const rawPlan = [];
    let origSeq = 0;
    let lastFirst = 0;

    const planPage = (p, blocked) => {
      const keptPanels = [];
      const pageIdxs = [];
      let totalOrigCaps = 0;
      for (const pn of p.panels || []) {
        const origCaps = pn.caps || [];
        totalOrigCaps += origCaps.length;
        if (!origCaps.length) {
          keptPanels.push({ pn, caps: [], idxs: [] });
          continue;
        }
        const mCaps = [];
        const mIdxs = [];
        for (const cap of origCaps) {
          const idx = findLine(cap, blocked);
          if (idx >= 0) {
            mCaps.push(cap);
            mIdxs.push(idx);
          }
        }
        if (mCaps.length) {
          keptPanels.push({
            pn: mCaps.length === origCaps.length ? pn : Object.assign({}, pn, { caps: mCaps }),
            caps: mCaps,
            idxs: mIdxs,
          });
          pageIdxs.push(...mIdxs);
        }
      }
      if (totalOrigCaps > 0 && !pageIdxs.length) return null;
      if (totalOrigCaps === 0 && !keptPanels.length) return null;
      const finalPanels = totalOrigCaps > 0 ? keptPanels : keptPanels;
      const filteredP = finalPanels.length === (p.panels || []).length && finalPanels.every((x, i) => x.pn === p.panels[i])
        ? p
        : Object.assign({}, p, { panels: finalPanels.map((x) => x.pn) });
      // Claim matched line indices: split-caption candidates share lineIdx cleanly via fullyUsed
      let ci = 0;
      for (const kp of finalPanels) {
        for (let k = 0; k < kp.caps.length; k++) {
          const idx = kp.idxs[k];
          used.add(idx);
          if (!isSplitCandidate(kp.caps[k], lines[idx])) fullyUsed.add(idx);
          ci++;
        }
      }
      const pgFirst = pageIdxs.length ? Math.min(...pageIdxs) : lastFirst;
      if (pageIdxs.length) lastFirst = pgFirst;
      return {
        p: filteredP,
        panelEntries: finalPanels,
        idxs: pageIdxs,
        first: pgFirst,
        origOrder: origSeq++,
      };
    };

    if (useOwnScript) {
      let ownIdx = 0;
      for (const p of entry.pages || []) {
        const panelEntries = [];
        const pageIdxs = [];
        for (const pn of p.panels || []) {
          const origCaps = pn.caps || [];
          const mIdxs = [];
          for (let k = 0; k < origCaps.length; k++) {
            mIdxs.push(ownIdx);
            used.add(ownIdx);
            fullyUsed.add(ownIdx);
            ownIdx++;
          }
          panelEntries.push({ pn, caps: origCaps, idxs: mIdxs });
          pageIdxs.push(...mIdxs);
        }
        const pgFirst = pageIdxs.length ? Math.min(...pageIdxs) : lastFirst;
        if (pageIdxs.length) lastFirst = pgFirst;
        rawPlan.push({ p, panelEntries, idxs: pageIdxs, first: pgFirst, origOrder: origSeq++ });
      }
    } else {
      for (const p of entry.pages || []) {
        const item = planPage(p, fullyUsed);
        if (item) rawPlan.push(item);
      }
    }

    // Splice matching sibling *-altNN pages chronologically for unmatched lines (legacy v3/v4 only)
    const altItems = [];
    if (!useOwnScript && entry.key && !/-alt\d+$/i.test(entry.key) && typeof window !== 'undefined' && window.COMIC_DATA) {
      const D = window.COMIC_DATA;
      const altRe = new RegExp('^' + escapeRe(entry.key) + '-alt\\d+$', 'i');
      const altKeys = Object.keys(D).filter((k) => altRe.test(k)).sort();
      for (const ak of altKeys) {
        // S4-BUG-05 visual guard: ch02-outro-alt01 artwork depicts Vio standing beside Kalen
        if (ak === 'ch02-outro-alt01' && !lines.some((l) => resolveSpeakerHeroId(l && l[0]) === 'vio')) {
          continue;
        }
        const ag = D[ak];
        for (const ap of (ag && ag.pages) || []) {
          const aItem = planPage(ap, used);
          if (aItem && aItem.idxs.length) {
            aItem.isSplicedAlt = true;
            altItems.push(aItem);
          }
        }
      }
    }

    // If any spliced *-altNN page falls strictly between two panels of a multi-panel parent page,
    // split that parent page into sub-chunks so chronological order is strictly preserved.
    const plan = [];
    if (altItems.length) {
      const altFirsts = altItems.map((a) => a.first);
      for (const item of rawPlan) {
        if (item.panelEntries.length <= 1) {
          plan.push(item);
          continue;
        }
        let chunks = [[]];
        let prevMax = -1;
        for (const pe of item.panelEntries) {
          const curMin = pe.idxs.length ? Math.min(...pe.idxs) : prevMax;
          const curMax = pe.idxs.length ? Math.max(...pe.idxs) : prevMax;
          if (chunks[chunks.length - 1].length && prevMax >= 0 && curMin > prevMax &&
              altFirsts.some((af) => af > prevMax && af < curMin)) {
            chunks.push([]);
          }
          chunks[chunks.length - 1].push(pe);
          if (curMax >= 0) prevMax = curMax;
        }
        if (chunks.length === 1) {
          plan.push(item);
        } else {
          for (const ch of chunks) {
            const cIdxs = ch.flatMap((x) => x.idxs);
            plan.push({
              p: Object.assign({}, item.p, { panels: ch.map((x) => x.pn) }),
              idxs: cIdxs,
              first: cIdxs.length ? Math.min(...cIdxs) : item.first,
              origOrder: origSeq++,
            });
          }
        }
      }
      plan.push(...altItems);
    } else {
      plan.push(...rawPlan);
    }
    plan.sort((a, b) => (a.first - b.first) || (a.origOrder - b.origOrder));

    // Mark splitFlags wherever >= 2 caps across the planned sequence share the same engine lineIdx
    const lineUseCount = new Map();
    for (const it of plan) {
      for (const idx of it.idxs) lineUseCount.set(idx, (lineUseCount.get(idx) || 0) + 1);
    }
    for (const it of plan) {
      it.splitFlags = it.idxs.map((idx) => (lineUseCount.get(idx) || 0) >= 2);
    }

    // 预载本组所有页图（一般 1-5 张），并在播放完毕或跳过后立即释放解码位图
    const preloaded = [];
    const preloadedBySrc = new Map();
    const preloadImg = (rel) => {
      if (!rel) return null;
      if (preloadedBySrc.has(rel)) return preloadedBySrc.get(rel);
      const im = new Image();
      im.decoding = 'async';
      im.src = (opts.base || '') + rel;
      preloaded.push(im);
      preloadedBySrc.set(rel, im);
      return im;
    };
    const titlePreload = entry.title && entry.title.image ? preloadImg(entry.title.image) : null;
    plan.forEach((it) => { it.preload = preloadImg(it.p.image); });

    const consumed = new Set();
    const hand = async (batch) => {            // 暂时收起漫画，把台词交给文字对话
      if (!batch.length || !opts.fallback) return;
      root.classList.remove('on'); await new Promise((r) => setTimeout(r, 300)); root.classList.add('gone');
      await opts.fallback(batch);
      root.classList.remove('gone'); requestAnimationFrame(() => root.classList.add('on'));
    };
    const flushBefore = async (limit) => {
      const batch = [];
      for (let i = 0; i < lines.length && i < limit; i++) if (!used.has(i) && !consumed.has(i)) { batch.push(lines[i]); consumed.add(i); }
      await hand(batch);
    };

    try {
      if (entry.title) { await titleCard(entry.title); releaseImg(titlePreload); }
      let n = 0;
      for (const item of plan) {
        n++;
        if (state.skipped) break;
        await flushBefore(item.first);
        const ok = await playPageMod17(entry, item.p, n, plan.length, item.idxs, used, consumed, hand, item.splitFlags);
        if (item.preload && !plan.slice(n).some((o) => o.preload === item.preload)) {
          releaseImg(item.preload);
        }
        item.preload = null;
        item.idxs.forEach((i) => consumed.add(i));
        if (!ok) {
          const uniq = [...new Set(item.idxs)].filter((i) => i >= 0 && i < lines.length);
          await hand(uniq.map((i) => lines[i]));
        }
      }
    } catch (e) {
      if (e !== SKIP) console.error(e);
    }
    /* MOD19_SEARCH_TRIGGERS_V1_PLAN_END */
    const skipped = state.skipped;
    preloaded.forEach(releaseImg);
    preloaded.length = 0;
    root.classList.remove('on');
    await new Promise((r) => setTimeout(r, 450));
    releaseAllImgs(cam);
    releaseAllImgs(stage);
    root.classList.add('gone');
    cam.innerHTML = '';
    cam.style.transition = 'none';
    cam.style.transform = 'none';
    if (flash && flash.getAnimations) flash.getAnimations().forEach((a) => a.cancel());
    stage.querySelectorAll('.cm-title').forEach((t) => { releaseAllImgs(t); t.remove(); });
    root.querySelectorAll('.cm-cap.screen,.cm-cap.fs').forEach((b) => b.remove());
    cleanupMod17Stage();   // 竖屏/整页大格时贴在屏幕底部的字幕挂在 root 上，跳过时也要清掉
    state = null;
    if (!skipped && !useOwnScript) {        // 剩下没有漫画的台词，照原顺序交还
      const rest = lines.filter((_, i) => !used.has(i) && !consumed.has(i));
      if (rest.length && opts.fallback) await opts.fallback(rest);
    }
    return { skipped };
  }

  // next(): 相当于点击（打完当前字 / 下一句）；skip(): 跳过整组。供手柄、PC 输入层直接调用
  window.ComicIntro = { play, PAGE_W, PAGE_H, active: () => !!state, next: advance, skip: skipAll, release: releaseIdle };

  /* MOD19_SEARCH_TRIGGERS_V1_HOOK_BEGIN */
  /* ---------- 按台词内容找漫画 ---------- */
  let IDX = null, _idxKeyCount = -1;
  function index() {
    const D = window.COMIC_DATA || {};
    const keys = Object.keys(D);
    if (IDX && _idxKeyCount === keys.length) return IDX;
    _idxKeyCount = keys.length;
    IDX = [];
    for (const key of keys) {
      // Exclude dead hover-tooltip duplicate groups (ch20-site-{0,1}, ch36-site-{0..3}) from runtime triggering
      if (/^ch\d+-site-\d+$/i.test(key)) continue;
      const g = D[key], caps = [];
      for (const p of g.pages || []) for (const pn of p.panels || []) for (const c of pn.caps || []) {
        if (c.match || c.matchEn || c.textEn) caps.push({ match: c.match || '', matchEn: c.matchEn || '', textEn: c.textEn || '', who: c.who || '' });
      }
      if (caps.length) {
        IDX.push({
          key,
          g,
          caps,
          isAlt: /-alt\d+$/i.test(key),
          byHero: g.byHero || '',
          byLineIdx: Number.isInteger(g.byLineIdx) ? g.byLineIdx : 0,
        });
      }
    }
    return IDX;
  }
  function find(lines) {
    if (!lines || !lines.length) return null;
    const lineCands = lines.map(lineMatchCandidates);
    let best = null;
    for (const it of index()) {
      let hit = 0;
      for (const c of it.caps) {
        if (lineCands.some((cands, li) => capMatchesLine(c, lines[li], cands))) hit++;
      }
      if (!hit) continue;
      const score = hit / it.caps.length;
      // Allow multi-line non-alt parent chapters to still match when multiple companions fell
      if (score < 0.5 && !( !it.isAlt && hit >= 2 && score >= 0.30 )) continue;
      let speakerRank = 1;
      if (it.byHero) {
        const rawSpeaker = lines[it.byLineIdx] ? lines[it.byLineIdx][0] : '';
        const actualHero = resolveSpeakerHeroId(rawSpeaker);
        if (actualHero) {
          if (actualHero !== it.byHero) continue;
          speakerRank = 2;
        } else {
          speakerRank = 0;
        }
      }
      const nonAltPri = it.isAlt ? 0 : 1;
      if (
        !best ||
        nonAltPri > best.nonAltPri ||
        (nonAltPri === best.nonAltPri && score > best.score) ||
        (nonAltPri === best.nonAltPri && score === best.score && speakerRank > best.speakerRank) ||
        (nonAltPri === best.nonAltPri && score === best.score && speakerRank === best.speakerRank && hit > best.hit)
      ) {
        best = { nonAltPri, score, speakerRank, hit, it };
      }
    }
    return best ? Object.assign({ key: best.it.key }, best.it.g) : null;
  }
  window.ComicHook = { find, count: () => index().length, reset: () => { IDX = null; _idxKeyCount = -1; } };
  /* MOD19_SEARCH_TRIGGERS_V1_HOOK_END */
})();
