// ==UserScript==
// @name         贴吧展开工具
// @name:en      tieba-archiver
// @namespace    https://gitee.com/xiao_Helium/tieba-archiver
// @version      1.0.2.3
// @description  把百度贴吧的帖子整理成「全楼层 + 全楼中楼 + 无广告」的完整 DOM，然后用 SingleFile 一键保存成保真单文件
// @author       xiao_He
// @homepageURL  https://gitee.com/xiao_Helium/tieba-archiver
// @supportURL   https://gitee.com/xiao_Helium/tieba-archiver/issues
// @downloadURL  https://gitee.com/xiao_Helium/tieba-archiver/raw/main/tieba-archiver.user.js
// @updateURL    https://gitee.com/xiao_Helium/tieba-archiver/raw/main/tieba-archiver.user.js
// @match        https://tieba.baidu.com/p/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 设计要点（改代码前先读）
 *
 * 1. 这个脚本**不生成 HTML**。它只做一件事：把当前页面的 DOM 改成「完整版」。
 *    真正的保存交给 SingleFile（它擅长把 DOM 序列化成自包含单文件）。
 *    好处是版式永远是贴吧原生的，不会出现「重建版式」这类难以维护的代码。
 *
 * 2. 贴吧是老式服务端渲染页面，一页 30 楼，每层楼是 div.l_post[data-pid][data-field]。
 *    data-field 是合法 JSON，里面有 content.post_no（楼层号）和 content.forum_id。
 *
 * 3. 楼中楼是**分页渲染**的：某层声称 42 条回复，DOM 里只有 9~10 条，
 *    楼层底部挂着一个原生分页器 li.lzl_li_pager[data-field='{"total_num":43,"total_page":5}']。
 *    v4 优先按 /p/comment 接口逐页拉，失败才退回点分页器；抓到的条目先收进 model，
 *    收尾再一次性写回页面。不要试图自己拼楼中楼的 HTML。
 *
 *    还有一点：容器 display:none 时贴吧根本不去加载，所以「点开」= 点它自己的
 *    「回复(N)」+ 把容器显示出来，然后**必须轮询等** ajax 回来（有转圈图标就多等一会儿）。
 *    等不到就把容器收起来，绝不能在存档里留一个永远转圈的空框。
 *
 * 4. 翻页拼接（?pn=2,3...）优先用 fetch + DOMParser：老版帖子是服务端渲染，
 *    fetch 回来的文档里楼层、首屏楼中楼都在，比 iframe 快一个数量级。
 *    iframe 只作为兜底：当 fetch 被风控/返回验证页/没有楼层时，才用沙箱 iframe 跑贴吧自己的 JS。
 *    sandbox 只给 allow-same-origin + allow-scripts：同源可读写，但拦截广告脚本改写顶层页面。
 *
 * 5. 楼中楼抓取和渲染分开：抓取阶段只把条目收进 state.lzlModel（每层一条记录），
 *    收尾时再按 model 一次性写回 DOM。贴吧自己的 ajax 晚到、把容器换掉，也只会写进
 *    已经被替换掉的旧节点，不再覆盖存档。最后再挂一个很轻的观察者做兜底恢复。
 *
 * 6. 楼层去重一律用 data-pid 做身份键，绝不用「条目数量」判断完成。
 *
 * 7. 楼中楼 li 的 data-field 是单引号伪 JSON，必须走 looseField() 容错解析，
 *    直接 JSON.parse 会抛错——这正是网上那些脚本「楼中楼全是匿名」的根因。
 */

(function () {
  'use strict';

  var VERSION = '1.0.2.3';

  // ---------------------------------------------------------------- 选择器

  var S = {
    list: '#j_p_postlist',
    floor: '.l_post[data-pid]',
    floorNoDf: '.l_post[data-pid]',
    pagerLi: 'li.l_pager',
    pagerA: 'li.l_pager a[href*="pn="]',
    replyNum: 'li.l_reply_num',
    lzlWrap: '.core_reply.j_lzl_wrapper',
    lzlReply: '.j_lzl_r.p_reply',
    lzlCont: '.j_lzl_container.core_reply_wrapper',
    lzlUl: 'ul.j_lzl_m_w',
    lzlItem: 'li.lzl_single_post',
    lzlPager: 'li.lzl_li_pager',
    lzlUnfold: 'a.lzl_link_unfold',
    postTail: '.post-tail-wrap'
  };

  // 清理名单：只放确认无疑是噪音的容器，宁缺勿滥（贴吧会改类名，宁可漏删）
  var NOISE_SELECTORS = [
    '.j_lzl_editor_container',      // 楼中楼输入框
    '.lzl_editor_container',
    'a.j_lzl_p',                    // “我也说一句”
    '.j_click_ad',
    '.pb-ad',
    '.post-ad',
    '.post_bubble_ad',
    '.j_post_bubble',
    '#lu_aside',                    // 右侧边栏里的广告位
    '.thread_ad',
    'div[data-ad]',
    // 帖子底部：发表回复编辑器、贴吧协议/投诉、页脚版权全删；
    // 但「N 回复贴，共1页 / 返回××吧」那一条留着（收尾用，见 cleanupNoise）
    '#tb_rich_poster_container',
    '.tb_rich_poster_container',
    '#rich_ueditor_tpl',
    '.tb_rich_poster',
    '#footer'
  ];

  // ---------------------------------------------------------------- 默认设置

  var DEFAULTS = {
    // 楼层筛选表达式：空 = 全部。支持 12 / 3-9 / 1,5,10-20 / 20- / -9
    floorRange: '',
    keepFirst: true,        // 筛选时始终保留 1 楼（楼主首帖，通常是帖子主旨）
    expandLzl: true,        // 是否补齐楼中楼
    lzlApi: true,           // 楼中楼优先走接口；失败自动退回点击
    cleanNoise: true,       // 是否清理广告与编辑器残留
    maxPages: 300,          // 最多翻多少页，防呆
    pageDelay: 700,         // 每页之间的等待毫秒（太快容易触发贴吧验证）
    hideUiOnSave: true,     // 默认跑完自动隐藏：保存时页面更干净
    settingsVersion: 4      // 老配置迁移用
  };

  var STORE_KEY = 'tiebaArchive.settings.v1';
  var HOST_ID = 'tieba-archive-host';

  // ---------------------------------------------------------------- 状态

  var state = {
    busy: false,
    stop: false,
    curPn: 1,
    totalPages: 1,
    seen: new Set(),        // 已收楼层的 data-pid
    lzlModel: new Map(),    // pid -> 该层楼中楼的最终数据（抓取阶段只写这里）
    obsSuppress: 0,         // 自己写 DOM 时临时屏蔽 observer，避免自激
    lzlPipeline: false,     // 收尾写回/固化的整段流程：这期间 observer 不参与
    lzlRepairLog: 0,        // 「被页面重渲染后按 model 恢复」的日志条数（防止刷屏）
    logs: [],
    stats: null
  };

  var settings = loadSettings();

  // ---------------------------------------------------------------- 小工具

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function num(v) {
    var n = parseInt(v, 10);
    return isFinite(n) ? n : 0;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/** 毫秒转「12.3s」，日志计时用 */
function fmtSec(ms) { return (Math.max(0, ms) / 1000).toFixed(1) + 's'; }

  /**
   * 轮询等待条件成立。fn 返回真值即通过。
   * 注意：fn 里不要做重活，这个函数会被高频调用。
   */
  function waitFor(fn, timeout, interval) {
    timeout = timeout || 3000;
    interval = interval || 100;
    return new Promise(function (resolve, reject) {
      var t0 = Date.now();
      function tick() {
        var v = false;
        try { v = fn(); } catch (e) { v = false; }
        if (v) return resolve(v);
        if (Date.now() - t0 > timeout) return reject(new Error('等待超时'));
        setTimeout(tick, interval);
      }
      tick();
    });
  }

  function waitForOk(fn, timeout, interval) {
    return waitFor(fn, timeout, interval).then(function () { return true; }, function () { return false; });
  }

  /**
   * 容错解析“伪 JSON”。
   * 贴吧有两类：合法 JSON（楼层 data-field）和单引号/裸键的伪 JSON（楼中楼 li、楼中楼分页器）。
   * 例：{'pid':'123','spid':'','user_name':'abc'} / {total_num:2,total_page:1}
   */
  function looseField(str) {
    var out = {};
    if (!str) return out;
    var s = String(str).trim();
    try {
      var v = JSON.parse(s);
      if (v && typeof v === 'object') return v;
    } catch (e) { /* 落到下面的正则解析 */ }
    var re = /(?:^|[{,\s])['"]?([A-Za-z_][\w-]*)['"]?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^,}\s]+))/g;
    var m;
    while ((m = re.exec(s))) {
      var val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
      if (val == null) continue;
      out[m[1]] = String(val).replace(/\\(['"\\])/g, '$1');
    }
    return out;
  }

  function loadSettings() {
    var out = {};
    var k;
    for (k in DEFAULTS) if (Object.prototype.hasOwnProperty.call(DEFAULTS, k)) out[k] = DEFAULTS[k];
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        for (k in out) if (Object.prototype.hasOwnProperty.call(saved, k)) out[k] = saved[k];
        // v4.0.7 起默认跑完自动隐藏；老配置只迁移一次。
        if (num(saved.settingsVersion) < 4) out.hideUiOnSave = true;
      }
    } catch (e) { /* localStorage 不可用就用默认值 */ }
    out.settingsVersion = 4;
    return out;
  }

  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* 忽略 */ }
  }

  // ---------------------------------------------------------------- 页面元信息

  function getTid() {
    var m = /\/p\/(\d+)/.exec(location.pathname + location.search);
    return m ? m[1] : '';
  }

  function getCurPn() {
    try {
      var u = new URL(location.href);
      return num(u.searchParams.get('pn')) || 1;
    } catch (e) { return 1; }
  }

  function pageUrl(pn) {
    var u = new URL(location.href);
    u.searchParams.set('pn', String(pn));
    return u.href;
  }

  function getTotalPages() {
    var max = 1;
    $$(S.pagerA).forEach(function (a) {
      var m = /[?&]pn=(\d+)/.exec(a.getAttribute('href') || '');
      if (m) max = Math.max(max, num(m[1]));
    });
    $$(S.pagerLi + ' a').forEach(function (a) {
      if (/尾页/.test(a.textContent || '')) {
        var m = /pn=(\d+)/.exec(a.getAttribute('href') || a.href || '');
        if (m) max = Math.max(max, num(m[1]));
      }
    });
    var rn = $(S.replyNum);
    if (rn) {
      var m2 = /共\s*(\d+)\s*页/.exec(rn.textContent || '');
      if (m2) max = Math.max(max, num(m2[1]));
    }
    return max;
  }

  function getReplyNumText() {
    var rn = $(S.replyNum);
    return rn ? (rn.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function cleanTitleText(t) {
    // 从第 2 页起，贴吧会把标题写成“回复：原标题”；归档拼成一页后这个前缀就多余了。
    return String(t || '').replace(/^\s*回复\s*[:：]\s*/, '').replace(/\s+/g, ' ').trim();
  }

  function getThreadTitle() {
    var cands = ['h1.core_title_txt', '.core_title_txt', '#j_core_title_wrap h1', '.core_title h1'];
    for (var i = 0; i < cands.length; i++) {
      var el = $(cands[i]);
      if (el) {
        var t = cleanTitleText(el.textContent);
        if (t) return t;
      }
    }
    var d = (document.title || '').trim();
    d = d.replace(/[_|]\s*百度贴吧\s*$/i, '').replace(/【[^】]*吧】/g, '').replace(/_百度贴吧.*$/, '').trim();
    return cleanTitleText(d) || '贴吧帖子';
  }

  // 页面滚动后贴吧会给标题栏加 fixed/absolute 类；保存时如果正滚着，存档里标题就会跑到最上面。
  function unfixTitleBar(root) {
    var n = 0;
    ['tbui_follow_fixed', 'core_title_absolute_bright', 'core_title_fixed', 'core_title_absolute', 'thread_theme_bright_absolute'].forEach(function (cls) {
      $$('.' + cls, root || document).forEach(function (el) {
        el.classList.remove(cls);
        n++;
      });
    });
    var wrap = $('#j_core_title_wrap');
    if (wrap && wrap.style) {
      wrap.style.position = '';
      wrap.style.top = '';
      wrap.style.left = '';
      wrap.style.right = '';
      wrap.style.zIndex = '';
    }
    if (n) log('清理：标题栏已恢复为普通文档流');
  }

  /**
   * 把标题栏钉死回文档流。
   * 贴吧的吸顶是 scroll 监听「加类 + 写内联 top」：收尾清一次没用——用户整理完滚着看帖、
   * 或保存工具自己滚动，都会把 tbui_follow_fixed / top:0px 再加回来，然后一起存进存档。
   * 这里注一条 id 优先级的 CSS（压得过 `.tbui_follow_fixed{position:fixed!important}`），
   * 类加不加回来都不影响渲染，SingleFile 也会把这条规则存进单文件。
   * 不在滚动时反复摘类：摘类会让标题栏在 fixed/static 之间来回跳，可能和贴吧的滚动监听打起来。
   */
  function guardTitleBar() {
    if (document.getElementById('ta-titlebar-guard')) return;
    var st = document.createElement('style');
    st.id = 'ta-titlebar-guard';
    st.textContent =
      '#j_core_title_wrap.tbui_follow_fixed,#j_core_title_wrap.core_title_absolute_bright,' +
      '#j_core_title_wrap.core_title_fixed,#j_core_title_wrap.core_title_absolute{' +
      'position:static!important;top:auto!important;left:auto!important;right:auto!important;' +
      'z-index:auto!important}';
    (document.head || document.documentElement).appendChild(st);
  }

  function normalizeThreadTitle(root) {
    $$('.core_title_txt', root || document).forEach(function (el) {
      var t = cleanTitleText(el.textContent);
      if (t) {
        el.textContent = t;
        el.setAttribute('title', t);
      }
    });
    var d = cleanTitleText(document.title);
    if (d) document.title = d;
  }

  function getForumName() {
    var el = $('a.card_title_fname') || $('.card_title_fname');
    if (el) {
      var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t.replace(/吧$/, '');
    }
    return '';
  }

  function getForumId() {
    var f = $(S.floor);
    if (!f) return '';
    var df = looseField(f.getAttribute('data-field'));
    var c = df && df.content;
    if (c && typeof c === 'object' && c.forum_id != null) return String(c.forum_id);
    return '';
  }

  function getFloorParent() {
    var f = $(S.list + ' ' + S.floor) || $(S.floor);
    return f ? f.parentElement : null;
  }

  // ---------------------------------------------------------------- 楼层身份

  // 楼层号缓存：用 WeakMap 而不是往 DOM 上写字，避免污染最终保存的 HTML
  var floorNoCache = new WeakMap();

  function floorNo(el) {
    var cached = floorNoCache.get(el);
    if (cached) return cached;
    var no = 0;
    var df = looseField(el.getAttribute('data-field'));
    if (df && df.content && typeof df.content === 'object') no = num(df.content.post_no);
    if (!no) {
      var tail = el.querySelector(S.postTail);
      var m = /(\d+)\s*楼/.exec((tail || el).textContent || '');
      if (m) no = num(m[1]);
    }
    floorNoCache.set(el, no);
    return no;
  }

  function allFloors(root) {
    return $$(S.floor, root || document);
  }

  /*
   * 楼层筛选表达式。
   *   12          只留 12 楼
   *   3-9         3 到 9 楼
   *   1,5,10-20   混写，逗号（中英文）、空格、分号、竖线都当分隔符
   *   20-         20 楼到最后
   *   -9          1 到 9 楼
   * 波浪号、破折号、全角减号都当连字符。返回 { intervals:[[a,b]...], bad:[...], has:bool }，
   * b 为 Infinity 表示不封顶。
   */
  function parseFloorSpec(spec) {
    var res = { intervals: [], bad: [], has: false };
    var s = String(spec == null ? '' : spec)
      .replace(/[，、；;|/\s]+/g, ',')      // 各种分隔符统一成逗号
      .replace(/[~～—–－_]/g, '-')          // 各种连字符统一成 -
      .replace(/,+/g, ',')
      .replace(/^,|,$/g, '');
    if (!s) return res;
    var parts = s.split(',');
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var m = /^(\d*)-(\d*)$/.exec(p);
      if (m && (m[1] || m[2])) {
        var a = m[1] ? num(m[1]) : 1;
        var b = m[2] ? num(m[2]) : Infinity;
        if (a > b) { var t = a; a = b; b = t; }
        if (a >= 1) res.intervals.push([a, b]);
      } else if (/^\d+$/.test(p)) {
        var n = num(p);
        if (n >= 1) res.intervals.push([n, n]);
      } else {
        res.bad.push(p);
      }
    }
    res.has = res.intervals.length > 0;
    return res;
  }

  function floorInSpec(no, spec) {
    if (!spec || !spec.has) return true;
    for (var i = 0; i < spec.intervals.length; i++) {
      var iv = spec.intervals[i];
      if (no >= iv[0] && no <= iv[1]) return true;
    }
    return false;
  }

  /** 表达式要求的最大楼层号；有不封顶的区间（20-）时返回 0，表示不要提前停止翻页 */
  function specMaxFloor(spec) {
    if (!spec || !spec.has) return 0;
    var max = 0;
    for (var i = 0; i < spec.intervals.length; i++) {
      if (!isFinite(spec.intervals[i][1])) return 0;
      max = Math.max(max, spec.intervals[i][1]);
    }
    return max;
  }

  /**
   * 把懒加载图片的地址搬到 src 上。
   * 贴吧正文图 / 楼中楼头像有时是 <img data-original="真实地址" src="占位">
   * 或者带 loading="lazy"，离屏时不加载。SingleFile 只认 src，
   * 不修这一步的话存下来的会是灰色占位图。
   */
  function fixLazyImages(root) {
    var attrs = ['data-original', 'data-src', 'data-lazy-src', 'data-lazy', 'data-echo',
      'data-actualsrc', 'data-original-src', 'data-tb-lazyload', 'data-ks-lazyload'];
    var imgs = root.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var im = imgs[i];
      var cand = '';
      for (var a = 0; a < attrs.length; a++) {
        var v = im.getAttribute(attrs[a]);
        if (v && /^(\/\/|https?:\/\/)/i.test(v)) { cand = v; break; }
      }
      if (!cand) continue;
      // 只有 src 是空的或者是占位/加载图时才搬过去，别把正常加载好的图换掉
      var cur = im.getAttribute('src') || '';
      if (!cur || /loading\.(gif|png|svg)|spinner|placeholder|blank\.|1px/i.test(cur)) {
        im.setAttribute('src', cand);
      }
      if (im.getAttribute('loading')) im.removeAttribute('loading');
    }
  }

  function maxFloorNo() {
    var max = 0;
    allFloors().forEach(function (f) { max = Math.max(max, floorNo(f)); });
    return max;
  }

  // ---------------------------------------------------------------- 日志与进度

  function log(msg, level) {
    var line = { t: new Date().toLocaleTimeString('zh-CN', { hour12: false }), msg: String(msg), level: level || 'info' };
    state.logs.push(line);
    if (state.logs.length > 300) state.logs.shift();
    if (level === 'error') console.error('[贴吧归档]', msg);
    else if (level === 'warn') console.warn('[贴吧归档]', msg);
    else console.log('[贴吧归档]', msg);
    renderLogs();
  }

  // ---------------------------------------------------------------- 界面

  var ui = {};

  function mountUI() {
    var existing = document.getElementById(HOST_ID);
    if (existing) {
      // 不是我们这版建的（旧脚本抢在前面挂了 UI），给个提示别让人以为「新版没生效」
      if (!isOwnHost(existing) && typeof showDuplicateHint === 'function') showDuplicateHint();
      return;
    }
    var host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-ta-ui', '1');
    host.setAttribute('data-ta-version', VERSION);
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483000;right:16px;top:96px;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;';
    var shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '.panel{width:332px;background:#fff;color:#1f2328;border:1px solid #d8dee4;border-radius:12px;',
      '  box-shadow:0 8px 28px rgba(0,0,0,.16);overflow:hidden;font-size:12.5px;line-height:1.55;}',
      '.hd{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#f6f8fa;border-bottom:1px solid #eaeef2;cursor:move;user-select:none;}',
      '.hd b{font-size:13px;font-weight:600;flex:1}',
      '.hd .ver{color:#8b949e;font-size:11px}',
      '.hd button{all:unset;cursor:pointer;width:20px;height:20px;text-align:center;border-radius:5px;color:#57606a}',
      '.hd button:hover{background:#eaeef2}',
      '.bd{padding:10px 12px 12px}',
      '.row{display:flex;gap:6px;align-items:center;margin-bottom:8px}',
      '.row label{color:#57606a;white-space:nowrap}',
      '.row input[type=number],.row input[type=text]{flex:1;min-width:0;padding:4px 6px;border:1px solid #d0d7de;border-radius:6px;',
      '  font-size:12.5px;background:#fff;color:#1f2328;box-sizing:border-box}',
      '.btns{display:flex;gap:6px;margin:10px 0 6px}',
      'button.act{all:unset;flex:1;text-align:center;padding:6px 0;border-radius:7px;font-size:12.5px;cursor:pointer;',
      '  background:#2da44e;color:#fff;font-weight:600}',
      'button.act:hover{filter:brightness(1.06)}',
      'button.act.sec{background:#f6f8fa;color:#24292f;border:1px solid #d0d7de;font-weight:500}',
      'button.act:disabled{opacity:.5;cursor:default}',
      '.bar{height:4px;background:#eaeef2;border-radius:2px;overflow:hidden;margin:8px 0 4px}',
      '.bar i{display:block;height:100%;width:0;background:#2da44e;transition:width .2s}',
      '.status{color:#57606a;font-size:11.5px;min-height:17px;word-break:break-all}',
      '.log{max-height:150px;overflow:auto;margin-top:8px;padding:6px 8px;background:#f6f8fa;border-radius:7px;',
      '  font:11px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all}',
      '.log div{margin:0} .log .warn{color:#9a6700} .log .error{color:#cf222e} .log .ok{color:#1a7f37}',
      '.tip{margin-top:8px;font-size:11px;color:#8b949e;line-height:1.5}',
      '.more{margin-top:6px}',
      '.more summary{cursor:pointer;color:#57606a;font-size:12px;outline:none}',
      '.more .row{margin-top:6px}',
      '.more .chk{gap:14px}',
      '.more .chk label{display:flex;align-items:center;gap:4px;color:#57606a;white-space:nowrap}',
      '.more .hint{font-size:11px;color:#8b949e;margin-top:2px}',
      '.banner{position:fixed;left:50%;top:0;transform:translate(-50%,0);max-width:min(760px,92vw);',
      '  background:#1f883d;color:#fff;padding:10px 16px;border-radius:0 0 10px 10px;font-size:13px;',
      '  box-shadow:0 4px 16px rgba(0,0,0,.2);display:none;z-index:2147483001}',
      '.banner .fn{font-weight:700}',
      '.banner .mini{font-size:11.5px;opacity:.85;margin-top:2px}',
      '.hidden{display:none!important}',
      '</style>',
      '<div class="panel">',
      '  <div class="hd"><b>贴吧归档</b><span class="ver">v' + VERSION + '</span>',
      '    <button class="min" title="收起">−</button></div>',
      '  <div class="bd">',
      '    <div class="row"><label>楼层</label>',
      '      <input type="text" class="range" placeholder="空 = 全部；可写 12 / 3-9 / 1,5,10-20 / 20-" spellcheck="false">',
      '    </div>',
      '    <div class="btns">',
      '      <button class="act run">开始整理</button>',
      '      <button class="act sec stop" disabled>停止</button>',
      '      <button class="act sec diag">诊断</button>',
      '    </div>',
      '    <div class="bar"><i></i></div>',
      '    <div class="status">就绪。点「开始整理」把全楼层 + 全楼中楼抓成完整 DOM。</div>',
      '    <details class="more"><summary>更多设置</summary>',
      '      <div class="row chk">',
      '        <label><input type="checkbox" class="keepFirst"> 保留 1 楼</label>',
      '        <label><input type="checkbox" class="cleanNoise"> 清理广告残留</label>',
      '      </div>',
      '      <div class="row chk">',
      '        <label><input type="checkbox" class="expandLzl"> 补齐楼中楼</label>',
      '        <label><input type="checkbox" class="hideUiOnSave"> 保存前隐藏面板</label>',
      '      </div>',
      '      <div class="row chk">',
      '        <label title="一次请求取回整层楼中楼；关掉则回到「点开+翻页」的老办法"><input type="checkbox" class="lzlApi"> 楼中楼走接口</label>',
      '      </div>',
      '    </details>',
      '    <div class="log"></div>',
      '    <div class="tip">整理完成后会提示「可以保存了」，此时点浏览器里的 SingleFile 扩展保存即可（文件名为标题）。</div>',
      '  </div>',
      '</div>',
      '<div class="banner"></div>'
    ].join('');

    document.body.appendChild(host);
    watchDuplicateHost(host);

    ui.host = host;
    ui.shadow = shadow;
    ui.panel = shadow.querySelector('.panel');
    ui.bd = shadow.querySelector('.bd');
    ui.range = shadow.querySelector('.range');
    ui.run = shadow.querySelector('.run');
    ui.stop = shadow.querySelector('.stop');
    ui.diag = shadow.querySelector('.diag');
    ui.bar = shadow.querySelector('.bar i');
    ui.status = shadow.querySelector('.status');
    ui.log = shadow.querySelector('.log');
    ui.banner = shadow.querySelector('.banner');

    ui.range.value = settings.floorRange || '';
    ui.keepFirst = shadow.querySelector('.keepFirst');
    ui.cleanNoise = shadow.querySelector('.cleanNoise');
    ui.expandLzl = shadow.querySelector('.expandLzl');
    ui.lzlApi = shadow.querySelector('.lzlApi');
    ui.hideUiOnSave = shadow.querySelector('.hideUiOnSave');
    ui.keepFirst.checked = !!settings.keepFirst;
    ui.cleanNoise.checked = !!settings.cleanNoise;
    ui.expandLzl.checked = !!settings.expandLzl;
    ui.lzlApi.checked = settings.lzlApi !== false;
    ui.hideUiOnSave.checked = !!settings.hideUiOnSave;

    ui.run.addEventListener('click', function () { startArchive(); });
    ui.stop.addEventListener('click', function () {
      state.stop = true;
      ui.stop.disabled = true;
      setStatus('正在停止…');
      log('已请求停止', 'warn');
    });
    ui.diag.addEventListener('click', function () { showDiag(); });
    shadow.querySelector('.min').addEventListener('click', function () {
      var hidden = ui.bd.classList.toggle('hidden');
      shadow.querySelector('.min').textContent = hidden ? '+' : '−';
    });

    function switchHandler(el, key) {
      el.addEventListener('change', function () {
        settings[key] = el.value;
        saveSettings();
      });
    }
    switchHandler(ui.range, 'floorRange');

    [
      [ui.keepFirst, 'keepFirst'],
      [ui.cleanNoise, 'cleanNoise'],
      [ui.expandLzl, 'expandLzl'],
      [ui.lzlApi, 'lzlApi'],
      [ui.hideUiOnSave, 'hideUiOnSave']
    ].forEach(function (pair) {
      pair[0].addEventListener('change', function () {
        settings[pair[1]] = !!pair[0].checked;
        saveSettings();
      });
    });

    // 拖动
    var hd = shadow.querySelector('.hd');
    var drag = null;
    hd.addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'BUTTON') return;
      drag = { x: e.clientX, y: e.clientY, r: host.getBoundingClientRect() };
      e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) {
      if (!drag) return;
      var nx = drag.r.left + (e.clientX - drag.x);
      var ny = drag.r.top + (e.clientY - drag.y);
      host.style.left = Math.max(0, nx) + 'px';
      host.style.top = Math.max(0, ny) + 'px';
      host.style.right = 'auto';
    });
    window.addEventListener('mouseup', function () { drag = null; });

    renderLogs();
  }

  function renderLogs() {
    if (!ui.log) return;
    var frag = document.createDocumentFragment();
    state.logs.forEach(function (l) {
      var d = document.createElement('div');
      if (l.level !== 'info') d.className = l.level;
      d.textContent = l.t + '  ' + l.msg;
      frag.appendChild(d);
    });
    ui.log.textContent = '';
    ui.log.appendChild(frag);
    ui.log.scrollTop = ui.log.scrollHeight;
  }

  function setStatus(t) { if (ui.status) ui.status.textContent = t; }
  function setProgress(p) { if (ui.bar) ui.bar.style.width = Math.max(0, Math.min(100, p)) + '%'; }

  function showBanner(html) {
    if (!ui.banner) return;
    ui.banner.innerHTML = html;
    ui.banner.style.display = 'block';
  }

  function hideBanner() { if (ui.banner) ui.banner.style.display = 'none'; }

  // ---------------------------------------------------------------- 保真隔离

  /** 隐藏自己注入的所有界面，避免被 SingleFile 一起存下来 */
  function hideOwnUI() {
    var host = document.getElementById(HOST_ID);
    if (host) host.style.display = 'none';
  }

  function showOwnUI() {
    var host = document.getElementById(HOST_ID);
    if (host) host.style.display = '';
  }

  // ---------------------------------------------------------------- 结构自检

  function checkStructure() {
    var issues = [];
    if (!getTid()) issues.push('URL 里没有 /p/<tid>，这不是帖子页');
    var floors = allFloors();
    if (!floors.length) {
      issues.push('一个楼层都没找到（选择器 ' + S.floor + ' 命中 0）；可能是新版页面、被限流或需要登录');
    }
    if (!getFloorParent()) issues.push('找不到楼层容器，翻页拼接会退化');
    if (!$(S.lzlWrap)) issues.push('没找到楼中楼容器，可能这帖没人回楼中楼，也可能是贴吧改版了');
    return issues;
  }

  // ---------------------------------------------------------------- 楼中楼

  /** 去空白（含 &nbsp;、全角空格），用来比对按钮文案 */
  function normText(s) {
    return String(s || '').replace(/[\s\u00a0\u3000]+/g, '').trim();
  }

  /** 元素在当前文档里真的占位吗（display:none 的展开链接点了也没用） */
  function isShown(el) {
    if (!el || !el.getClientRects) return false;
    var r = el.getClientRects();
    return !!r.length;
  }

  function lzlWrap(floorEl) {
    return floorEl.querySelector(S.lzlWrap) ||
      floorEl.querySelector('.core_reply.j_lzl_wrapper, .core_reply, .j_lzl_wrapper');
  }

  /**
   * 楼中楼容器。
   * 老版是 `.j_lzl_container.core_reply_wrapper`，新版类名改过好几次，
   * 以前这里只要匹配不上就返回 null，于是整个楼中楼被当成「没人回复」跳过——
   * 「前面的楼中楼没展开」「后面只剩一个空框」都是这么来的。现在逐级兜底。
   */
  function lzlContainer(floorEl) {
    var c = floorEl.querySelector(S.lzlCont);
    if (c) return c;
    c = floorEl.querySelector('.j_lzl_container, .lzl_container, .core_reply_wrapper, .lzl_wrapper');
    if (c) return c;
    var ul = floorEl.querySelector(S.lzlUl) || floorEl.querySelector('ul.lzl_m_w, ul.lzl_single_list');
    if (ul && ul.parentElement) return ul.parentElement;
    var rep = floorEl.querySelector(S.lzlReply) || floorEl.querySelector('.j_lzl_r, .p_reply');
    if (rep) return rep.parentElement || rep;
    return null;
  }

  function lzlUl(wrap) {
    if (!wrap) return null;
    if (wrap.tagName === 'UL') return wrap;
    return wrap.querySelector(S.lzlUl) ||
      wrap.querySelector('ul.lzl_m_w, ul.lzl_single_list') || null;
  }

  /** 从 data-field 里读楼中楼总数（不同版本的字段名不一样） */
  function lzlClaimRaw(floorEl) {
    var max = 0;
    var nodes = [lzlContainer(floorEl), floorEl.querySelector(S.lzlReply), lzlWrap(floorEl)];
    for (var i = 0; i < nodes.length; i++) {
      if (!nodes[i]) continue;
      var df = looseField(nodes[i].getAttribute('data-field'));
      max = Math.max(max, num(df.total_num), num(df.comment_num));
    }
    // 楼层自己的 data-field 里也有：{"content":{"post_no":4,"comment_num":25,...}}。
    // 有些页面容器上的 total_num 是 null（还没回填），这里能兜住。
    var fd = looseField(floorEl.getAttribute('data-field'));
    if (fd.content) max = Math.max(max, num(fd.content.comment_num));
    max = Math.max(max, num(fd.comment_num));
    return max;
  }

  /** 楼中楼外层（含分页器/「还有N条」按钮）的文字，跳过每条楼中楼自己的正文 */
  function lzlTextOfShell(wrap) {
    var parts = [];
    var walk = function (node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var c = node.childNodes[i];
        if (c.nodeType === 3) { parts.push(c.nodeValue); continue; }
        if (c.nodeType !== 1) continue;
        var cls = c.getAttribute ? (c.getAttribute('class') || '') : '';
        if (/lzl_single_post|lzl_content_main/.test(cls)) continue;
        walk(c);
      }
    };
    walk(wrap);
    return normText(parts.join(' '));
  }

  /**
   * 从文案里读楼中楼总数。
   * 老版是「回复(42)」，新版是「还有20条回复，点击查看」——后面这种没有 data-field，
   * 只能 已有条数 + 剩余条数 算出来。
   */
  function lzlClaimFromText(floorEl, shown) {
    var wrap = lzlWrap(floorEl) || floorEl;
    var t = lzlTextOfShell(wrap);
    var best = 0;
    var m;
    var re1 = /回复[（(](\d+)[)）]/g;
    while ((m = re1.exec(t))) best = Math.max(best, num(m[1]));
    var re2 = /还有(\d+)条?(?:回复|评论)/g;
    while ((m = re2.exec(t))) best = Math.max(best, (shown || 0) + num(m[1]));
    var re3 = /共(\d+)条?(?:回复|评论)/g;
    while ((m = re3.exec(t))) best = Math.max(best, num(m[1]));
    return best;
  }

  function lzlClaim(floorEl, shown) {
    // 接口翻到空页时服务器已经明说了「就这么多」，此时不要再信页面上那个偏大的数字
    var ids = floorIds(floorEl);
    if (ids.pid && lzlApiTotal.has(ids.pid)) return lzlApiTotal.get(ids.pid);
    return Math.max(lzlClaimRaw(floorEl), lzlClaimFromText(floorEl, shown || 0));
  }

  var lzlUid = new WeakMap();
  var lzlUidSeq = 0;

  /**
   * 楼中楼条目身份键。
   * 旧实现优先用 pid，但同层所有条目的 pid 可能都是楼层号，结果整层被去重成一条。
   * 现在：spid 是真正唯一 id；没有 spid 时把 pid/作者/时间/正文/原始 data-field 一起做复合键，
   * 只有连 data-field 都没有的节点才退到 WeakMap 唯一键——宁可重复，也不把两条真实回复合并。
   */
  function lzlKey(li) {
    var df = looseField(li.getAttribute('data-field'));
    if (df.spid) return 's:' + String(df.spid);
    var body = li.querySelector('.lzl_content_main');
    var text = ((body ? body.textContent : li.textContent) || '').replace(/\s+/g, ' ').slice(0, 200);
    var raw = li.getAttribute('data-field') || '';
    var author = String(df.user_name || df.author || df.name || '');
    var time = String(df.date || df.time || df.create_time || '');
    var pid = df.pid ? String(df.pid) : '';
    if (pid) {
      var fl = li.closest ? li.closest(S.floor) : null;
      var floorPid = fl ? floorIds(fl).pid : '';
      // 只有确认它挂在某一层里、且 pid 不是楼层 pid 时，pid 才能单独当键。
      // 接口返回的 li 是游离节点（没有楼层上下文），不能拿同层 pid 去重整层。
      if (fl && pid !== floorPid) return 'p:' + pid;
    }
    if (raw || author || time) {
      return 't:' + [author, time, text, raw.slice(0, 160)].join('|');
    }
    var uid = lzlUid.get(li);
    if (!uid) { uid = 'u:' + (++lzlUidSeq); lzlUid.set(li, uid); }
    return uid;
  }

  /**
   * 把 root（整层，不只是容器）里现存的楼中楼条目收进 bag，返回新增条数。
   * 按整层收是为了兜住新版页面：ajax 回来时它可能把条目渲染到另一个容器里，
   * 之前钉死 ul.j_lzl_m_w，容器一换就一条都收不到。
   */
  function harvestLzl(root, bag) {
    if (!root) return 0;
    var added = 0;
    var items = root.querySelectorAll(S.lzlItem + ', li.lzl_single_post');
    for (var i = 0; i < items.length; i++) {
      var li = items[i];
      var k = lzlKey(li);
      if (!bag.has(k)) { bag.set(k, li); added++; }
    }
    return added;
  }

  /** 把楼中楼容器强制展开（有些层默认折叠） */
  function revealLzl(floorEl) {
    var cont = lzlContainer(floorEl);
    if (cont) {
      if (cont.classList) cont.classList.remove('hideLzl');
      var st = cont.getAttribute('style') || '';
      if (/display\s*:\s*none/i.test(st)) cont.style.display = 'block';
      cont.style.maxHeight = 'none';
      cont.style.overflow = 'visible';
      cont.style.minHeight = '0';
      var ul = lzlUl(cont);
      if (ul) ul.style.display = '';
    }
    var wrap = lzlWrap(floorEl);
    if (wrap && /display\s*:\s*none/i.test(wrap.getAttribute('style') || '')) wrap.style.display = '';
  }

  /** 一条楼中楼都拿不到时把容器收起，别在存档里留一个空框或死圈 */
  function hideLzl(floorEl) {
    var cont = lzlContainer(floorEl);
    if (cont) {
      cont.style.display = 'none';
      // 贴吧给「还没人回复」的容器留了 min-height:50px，不压掉就是一条白带
      cont.style.minHeight = '0';
      stripLzlLoading(cont);
    }
    // 注意：不要动 lzlWrap。2026 年的结构里它包着「IP属地 / N楼 / 时间」那条尾巴，
    // 整块隐藏会把楼层信息一起吞掉。
  }

  /** 容器是不是「贴吧留了位置、但内容还没来」的样子（.hideLzl / min-height:50px） */
  function lzlPending(floorEl) {
    var cont = lzlContainer(floorEl);
    if (!cont) return false;
    var st = cont.getAttribute('style') || '';
    if (/display\s*:\s*none/i.test(st)) return false;
    if (cont.classList && cont.classList.contains('hideLzl')) return true;
    return /min-height\s*:\s*[1-9]\d*px/i.test(st);
  }

  /** 在楼中楼容器末尾加一行灰色说明（静态存档里比白框、死链都诚实） */
  function lzlNote(floorEl, text) {
    var cont = lzlContainer(floorEl) || lzlWrap(floorEl);
    if (!cont) return;
    if (cont.querySelector('.ta-lzl-missing')) return;
    var doc = cont.ownerDocument || document;
    var note = doc.createElement('div');
    note.className = 'ta-lzl-missing';
    note.setAttribute('style', 'color:#999;font-size:12px;line-height:1.9;padding:6px 10px;');
    note.textContent = text;
    cont.appendChild(note);
    if (cont.classList && cont.classList.contains('hideLzl')) cont.classList.remove('hideLzl');
    revealLzl(floorEl);
    stripLzlLoading(cont);
  }

  // ---------------------------------------------------------------- 楼中楼接口

  /*
   * 楼中楼直接问服务器要：/p/comment 返回的就是页面上那一段 <li class="lzl_single_post"> 的 HTML，
   * 和「点开 + 翻页」拿到的是同一份东西——头像、表情图都是服务器直接给的，
   * 既不用我们自己拼结构，也不存在表情代号画不出来的问题。
   * 实测一页 10 条左右，pn 从 1 递增到返回空为止。
   * 任何一步失败（403 / 限流 / 返回不是 li）都要安静退回点击流程，不能比原来更差。
   */
  var LZL_API_SIZE = 10;                 // 一页大致条数；只用来判断「这页是不是最后一页」
  var LZL_API_MAX_PAGES = 60;            // 单层最多翻多少页，防接口异常时无限请求
  var lzlApiDead = 0;                    // 硬失败累计次数（统计用）
  var lzlApiStats = { floors: 0, fail: 0 };
  var lzlApiCache = new Map();           // pid -> 只缓存「确认完整」的结果
  var lzlApiTotal = new Map();           // pid -> 服务器明确给出的条数（翻到空页/短页才算）
  var lzlApiTrace = [];                  // 诊断用：每层一行
  var lzlApiCounted = new Set();         // 已经算进 floors 的 pid（同一层可能请求多次）
  var lzlApiSkip = 0;                    // 接口连续硬失败后，先跳过这么多层再试
  var lzlApiLast = 0;                    // 上次请求时间，用来给请求之间留间隔

  function resetLzlApiState() {
    lzlApiDead = 0;
    lzlApiStats = { floors: 0, fail: 0 };
    lzlApiCache = new Map();
    lzlApiTotal = new Map();
    lzlApiTrace = [];
    lzlApiCounted = new Set();
    lzlApiSkip = 0;
    lzlApiLast = 0;
  }

  /** 每次请求之间都留 120ms；不再一层楼一次并发几十个请求 */
  async function lzlApiPace() {
    var gap = 120 - (Date.now() - lzlApiLast);
    if (gap > 0) await sleep(gap);
    lzlApiLast = Date.now();
  }

  /** 楼层 data-field 里带着 tid / fid / pid，接口要用 */
  function floorIds(floorEl) {
    var c = looseField(floorEl.getAttribute('data-field')).content || {};
    return {
      tid: String(c.thread_id || ''),
      fid: String(c.forum_id || ''),
      pid: String(c.post_id || ''),
      no: String(c.post_no || '?')
    };
  }

  function lzlCommentUrl(ids, pn) {
    return '/p/comment?ie=utf-8&tid=' + ids.tid + '&pid=' + ids.pid + '&pn=' + pn;
  }

  /** 接口返回的是 <li> 序列（没有外层列表），包一层 ul 再取 */
  function parseLzlHtml(text, doc) {
    var out = [];
    if (!text || text.indexOf('lzl_single_post') < 0) return out;
    var box = (doc || document).createElement('ul');
    box.innerHTML = text;
    Array.prototype.slice.call(box.querySelectorAll('li.lzl_single_post')).forEach(function (li) {
      out.push(li);
    });
    return out;
  }

  /**
   * 取一页楼中楼。
   * 关键：把「网络失败」「403/安全验证」「真的空页」分开。旧实现把三者都塞进 sawEmpty，
   * 结果一页 403 就把整层当成「服务器就这么多」，静默截断。
   */
  async function getLzlPage(ids, pn, fresh) {
    var url = lzlCommentUrl(ids, pn) + (fresh ? '&_=' + Date.now() : '');
    try {
      var r = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'text/html, */*;q=0.01' }
      });
      if (r.status === 403 || r.status === 429 || r.status === 503) {
        return { status: 'blocked', error: 'HTTP ' + r.status, bytes: 0, head: '' };
      }
      if (!r.ok) return { status: 'error', error: 'HTTP ' + r.status, bytes: 0, head: '' };
      var txt = await r.text();
      var head = String(txt || '').replace(/\s+/g, ' ').slice(0, 90);
      var items = parseLzlHtml(txt, document);
      if (items.length) return { status: 'ok', items: items, bytes: txt.length, head: head };
      if (/安全验证|访问异常|验证码|请稍后|百度安全|verify|forbidden/i.test(txt)) {
        return { status: 'blocked', error: '安全验证页', bytes: txt.length, head: head };
      }
      return { status: 'empty', items: [], bytes: txt.length, head: head };
    } catch (e) {
      return { status: 'error', error: (e && e.message) || String(e), bytes: 0, head: '' };
    }
  }

  /**
   * 拿一层楼中楼。返回结构化结果（即使 0 条也返回对象）：
   *   { status:'ok'|'empty'|'partial'|'blocked'|'error'|'duplicate',
   *     nodes, total:Number|null, exhausted:Boolean, error, pages, bytes }
   * 只有 exhausted 才写 lzlApiTotal / 缓存；403 或部分结果绝不冒充完整。
   */
  async function fetchLzlApi(floorEl, claim, fresh) {
    var ids = floorIds(floorEl);
    if (!ids.tid || !ids.pid) return null;
    if (!fresh && lzlApiCache.has(ids.pid)) return lzlApiCache.get(ids.pid);

    var limit = num(claim) || 0;
    // 按实际需要翻页：claim=5 就只请求 1 页，不再固定至少 2 页。
    // 一页通常 10 条，短页/空页就是最后一页；不靠 claim 猜结束。
    var maxPages = limit
      ? Math.min(LZL_API_MAX_PAGES, Math.max(1, Math.ceil(limit / LZL_API_SIZE)))
      : 30;
    var t0 = Date.now();
    var nodes = [];
    var seen = new Set();
    var pagesUsed = 0;
    var bytes = 0;
    var lastErr = '';
    var status = 'ok';
    var exhausted = false;

    for (var pn = 1; pn <= maxPages && !state.stop; pn++) {
      await lzlApiPace();
      var page = await getLzlPage(ids, pn, fresh);
      pagesUsed = pn;
      bytes += page.bytes || 0;
      lastErr = page.error || lastErr;

      if (page.status === 'blocked' || page.status === 'error') {
        status = page.status;
        break;
      }
      if (page.status === 'empty') {
        if (pn === 1 && limit > 0 && !nodes.length) {
          // 页面说有条目、接口第一页却是空：可能被吞了，也可能真被删光。
          // 不写 total，留给点击兜底/诊断，不把「0 条」当权威。
          status = 'empty';
        } else {
          status = 'ok';
          exhausted = true;
        }
        break;
      }

      var added = 0;
      page.items.forEach(function (li) {
        var key = lzlKey(li);
        if (seen.has(key)) return;
        seen.add(key);
        nodes.push(li);
        added++;
      });
      if (!added) { status = 'duplicate'; lastErr = '重复页'; break; }

      if (limit && nodes.length >= limit) {
        // 刚好够 claim：如果这页是短页，说明也到结尾了；
        // 如果这页刚好满 10 条，不能就此断定服务器只有这么多——
        // 再翻一页确认，否则 claim=10/20/30 的层会漏掉后面的条目。
        if (page.items.length < LZL_API_SIZE) { exhausted = true; break; }
        if (maxPages < LZL_API_MAX_PAGES) { maxPages++; continue; }
        break;
      }
      if (page.items.length < LZL_API_SIZE) { exhausted = true; break; }
    }

    if (status === 'ok' && !exhausted && state.stop) status = 'partial';
    if (status === 'ok' && !exhausted && pagesUsed >= maxPages) status = 'partial';
    if (status === 'ok' && !exhausted && limit && nodes.length >= limit) status = 'partial';

    var res = {
      status: status,
      nodes: nodes,
      total: exhausted ? nodes.length : null,
      exhausted: exhausted,
      error: lastErr,
      pages: pagesUsed,
      bytes: bytes
    };

    if (status === 'blocked' || status === 'error') {
      lzlApiDead++;
      lzlApiStats.fail++;
      // 当前层已经失败，后面几层先别撞同一堵墙；隔几层再试。
      lzlApiSkip = Math.max(lzlApiSkip, nodes.length ? 3 : 6);
      log('楼中楼接口不可用（楼 ' + ids.no + '）：' + lastErr + '，先跳过几层再试', 'warn');
    } else if (status === 'empty' && limit > 0) {
      log('楼中楼接口返回空（楼 ' + ids.no + '，页面说 ' + limit + ' 条，返回 ' +
        bytes + ' 字节：' + (page && page.head ? page.head : '空') + '）', 'warn');
    } else {
      lzlApiDead = 0;
    }

    if ((nodes.length || exhausted) && !lzlApiCounted.has(ids.pid)) {
      lzlApiCounted.add(ids.pid);
      lzlApiStats.floors++;
    }
    if (exhausted && status === 'ok') {
      lzlApiTotal.set(ids.pid, nodes.length);
      lzlApiCache.set(ids.pid, res);
    }
    lzlApiTrace.push('楼' + ids.no + '=' + nodes.length + '/' + (limit || '?') + ' ' +
      status + (exhausted ? '(完)' : '') + ' ' + pagesUsed + '页 ' +
      ((Date.now() - t0) / 1000).toFixed(1) + 's');
    return res;
  }

  /**
   * 声称有 N 条楼中楼、但一条也没抓到时，清掉容器再留一行说明。
   * 总比什么都不留、或者留一个 50px 的白框强：至少让人知道原帖这里还有内容。
   */
  function markLzlMissing(floorEl, claim) {
    var cont = lzlContainer(floorEl);
    if (cont) {
      // 只清楼中楼自己的东西，尾巴（IP属地/楼号/时间）可能在同一个外层里，留着
      Array.prototype.slice.call(cont.children).forEach(function (n) {
        var cls = n.getAttribute ? (n.getAttribute('class') || '') : '';
        if (/core_reply_tail|post-tail-wrap/.test(cls)) return;
        n.remove();
      });
      if (cont.classList && cont.classList.contains('hideLzl')) cont.classList.remove('hideLzl');
      cont.style.minHeight = '0';
    }
    lzlNote(floorEl, '楼中楼 ' + claim + ' 条，展开失败未能抓取（原帖页面可见）');
  }

  /**
   * 找一个楼层里楼中楼分页器上的“第 p 页”链接。
   * 贴吧的写法是 <a href="#2">2</a>，所以既不该跳转也能被 .click() 触发。
   */
  function findLzlPageLink(floorEl, p) {
    var pagers = [lzlContainer(floorEl), floorEl].filter(Boolean);
    for (var i = 0; i < pagers.length; i++) {
      var anchors = pagers[i].querySelectorAll(S.lzlPager + ' a, .lzl_li_pager a');
      for (var j = 0; j < anchors.length; j++) {
        var h = (anchors[j].getAttribute('href') || '').trim();
        if (h === '#' + p) return anchors[j];
      }
    }
    return null;
  }

  function findLzlNextLink(floorEl) {
    var anchors = floorEl.querySelectorAll(S.lzlPager + ' a, .lzl_li_pager a');
    for (var i = 0; i < anchors.length; i++) {
      if (/下一页/.test(anchors[i].textContent || '')) return anchors[i];
    }
    return null;
  }

  function lzlTotalPages(floorEl) {
    var pages = 1;
    var pagers = floorEl.querySelectorAll(S.lzlPager + ', .lzl_li_pager');
    for (var i = 0; i < pagers.length; i++) {
      var df = looseField(pagers[i].getAttribute('data-field'));
      pages = Math.max(pages, num(df.total_page));
      var anchors = pagers[i].querySelectorAll('a');
      for (var j = 0; j < anchors.length; j++) {
        var h = (anchors[j].getAttribute('href') || '').trim();
        if (/^#\d+$/.test(h)) pages = Math.max(pages, num(h.slice(1)));
      }
    }
    return pages;
  }

  /*
   * 点击保护。
   * 我们点的是贴吧自己的「第 N 页」链接（href="#2"），正常情况下不会跳转；
   * 但为了兜住极端情况（href 是真实地址），在目标文档上挂一个捕获期监听，
   * 只在「由脚本触发的点击」期间 preventDefault。
   * 用 preventDefault 而不是 stopPropagation：贴吧的 ajax 是在冒泡期由 jQuery 代理的，
   * 阻止冒泡会把真正干活的处理函数一起掐掉。
   * 注意文档可能是 iframe 里的（翻页抓取时），所以按 ownerDocument 分别挂。
   */
  var guardDocs = new WeakSet();

  function ensureGuard(doc) {
    if (!doc || guardDocs.has(doc)) return;
    guardDocs.add(doc);
    doc.addEventListener('click', function (e) {
      if (doc.__taGuard && e.target && e.target.closest) e.preventDefault();
    }, true);
  }

  function guardedClick(el) {
    if (!el) return false;
    var doc = el.ownerDocument || document;
    ensureGuard(doc);
    var saved = doc.__taGuard;
    doc.__taGuard = true;
    try {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: doc.defaultView }));
    } catch (e) {
      try { el.click(); } catch (e2) { /* 放弃 */ }
    }
    doc.__taGuard = saved;
    return true;
  }

  var LZL_MORE_RE = /回复[（(]\d+[)）]|还有\d+条?(?:回复|评论)|点击查看|展开(?:更多|全部|回复)|查看更多|查看全部|更多回复/;
  var LZL_FOLD_RE = /收起/;

  /**
   * 找楼中楼里「还能再放出来一些」的按钮。
   * 老版是 a.lzl_link_unfold（文案「回复(42)」），新版是「还有20条回复，点击查看」；
   * 类名换过好几轮，所以按文案找，并避开楼中楼正文和帖子正文里的「展开」。
   */
  function findLzlMore(floorEl) {
    var wrap = lzlWrap(floorEl) || floorEl;

    // 先认贴吧自己的展开入口。它的文案不一定是「回复(25)」：
    // 数量还没取回来时就是光秃秃两个字「回复」，旧规则按文案匹配会整个漏掉。
    var anchors = wrap.querySelectorAll('a.lzl_link_unfold, .lzl_link_unfold');
    var hiddenAnchor = null;
    for (var a = 0; a < anchors.length; a++) {
      if (LZL_FOLD_RE.test(normText(anchors[a].textContent))) continue;
      if (isShown(anchors[a])) return anchors[a];
      if (!hiddenAnchor) hiddenAnchor = anchors[a];
    }
    if (hiddenAnchor) {
      // 只有「容器确实还收着」的时候才去点这个藏起来的入口：
      // 展开态它也是 display:none，点下去等于收起，反而把刚拿到的条目藏回去。
      var cont = lzlContainer(floorEl);
      var collapsed = !cont || /display\s*:\s*none/i.test(cont.getAttribute('style') || '');
      if (collapsed || !floorEl.querySelector(S.lzlItem)) return hiddenAnchor;
    }

    var els = wrap.querySelectorAll('a, span, button, div[role="button"]');
    var hidden = null;
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.closest && el.closest('li.lzl_single_post, .lzl_content_main, .d_post_content')) continue;
      var t = normText(el.textContent);
      if (!t || t.length > 40) continue;
      if (LZL_FOLD_RE.test(t)) continue;
      if (!LZL_MORE_RE.test(t)) continue;
      // 可见的优先；都不可见时退而点老版的 a.lzl_link_unfold（折叠态它本来是灰的）
      if (!isShown(el)) { if (!hidden) hidden = el; continue; }
      return el;
    }
    return hidden;
  }

  /**
   * 点完之后等条目长出来。轮询到「条数变多、且转圈图消失」就立刻返回，
   * 不再像以前那样按固定的 3 秒 / 1.5 秒硬等——一层多花的 3 秒乘上几十层就是几分钟。
   */
  async function waitLzlGrow(floorEl, bag, before, maxMs) {
    var t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      harvestLzl(floorEl, bag);
      if (bag.size > before && !hasLzlLoading(floorEl)) return true;
      await sleep(100);
    }
    harvestLzl(floorEl, bag);
    return bag.size > before;
  }

  /**
   * 反复点「展开 / 还有N条回复 / 下一页」，直到条数够（或者确实点不动了）。
   * 老版楼中楼是每页 10 条的分页器，新版是「还有20条回复，点击查看」式的分批放，
   * 以前只点一次就去等分页器，所以新版页面上永远停在第一屏。
   */
  async function expandLzl(floorEl, bag, claim, budgetMs) {
    if (floorEl.ownerDocument !== document) {
      // 在 iframe 里：先滚进视口，贴吧的懒加载/展开才会认
      try { floorEl.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ }
    }

    var limit = claim || Infinity;
    var maxRounds = claim ? 10 : 2;   // 连数量都不知道的层不值得反复试
    // 接口已经试过还缺口时，点击只是兜底，给 3 秒就够；只有用户明确关掉接口才给 9 秒。
    var deadline = Date.now() + (budgetMs || 9000);

    for (var round = 0; round < maxRounds && bag.size < limit && !state.stop; round++) {
      if (Date.now() > deadline) break;
      var more = findLzlMore(floorEl);
      if (!more) break;
      // 已经有条目、还只找得到一个隐藏的旧「回复(N)」：那是展开态残留，点了只会收起
      if (bag.size && !isShown(more) && !hasLzlLoading(floorEl)) break;
      var before = bag.size;
      guardedClick(more);
      // 这一步不能省：容器一直是 display:none 时贴吧根本不会去请楼中楼，
      // 点完必须把它撑开再等。v0.2.5 把它删了，结果所有需要点击的楼层拿到的都是 0 条。
      revealLzl(floorEl);
      var grew = await waitLzlGrow(floorEl, bag, before, hasLzlLoading(floorEl) ? 2500 : 1500);
      if (grew) continue;

      // 没长：可能是贴吧把「撑开容器」误当成已展开、这一下反而收起了，短等一次再点
      var again = findLzlMore(floorEl);
      if (!again || !isShown(again)) break;
      guardedClick(again);
      revealLzl(floorEl);
      if (!(await waitLzlGrow(floorEl, bag, before, 1500))) break;
    }

    // 老式分页器（ul 里带 li.lzl_li_pager）
    if (bag.size < limit && !state.stop) {
      var totalPages = Math.min(lzlTotalPages(floorEl), 200);
      for (var p = 2; p <= totalPages; p++) {
        if (state.stop || bag.size >= limit) break;
        var link = findLzlPageLink(floorEl, p) || findLzlNextLink(floorEl);
        if (!link) break;
        var b2 = bag.size;
        guardedClick(link);
        if (!(await waitLzlGrow(floorEl, bag, b2, 1800))) break;
      }
      // 分页器上往往只画当前页 ±1 的页码，靠 #N 点不全，再顺着「下一页」补几次
      var hops = 0;
      while (bag.size < limit && hops < 6 && !state.stop) {
        var next = findLzlNextLink(floorEl);
        if (!next || /disabled|no_next/i.test(next.className || '')) break;
        var b3 = bag.size;
        guardedClick(next);
        if (!(await waitLzlGrow(floorEl, bag, b3, 1500))) break;
        hops++;
      }
    }
  }

  /**
   * 盯着「还有N条回复，点击查看」「收起回复」「页码」这些控件：清掉之后，
   * 贴吧自己的脚本还会在滚动/懒加载时把它们重新插回来（楼层被我们挪过位置，它以为还没展开）。
   * 一次性的清理永远追不上，索性挂个观察者，谁来插谁被删。
   */
  function watchLzlControls() {
    if (state.lzlObserver) {
      try { state.lzlObserver.disconnect(); } catch (e) { /* 忽略 */ }
      state.lzlObserver = null;
    }
    if (!document.body) return;
    var pending = 0;
    var pendingFloors = new Set();
    var CONTROL_SEL = '.lzl_more, .j_lzl_more, .lzl_link_unfold, .lzl_link_fold, .lzl_li_pager';

    var scheduleClean = function () {
      if (pending) return;
      pending = setTimeout(function () {
        pending = 0;
        state.obsSuppress++;
        try { cleanLzlControls(document); } finally {
          setTimeout(function () { state.obsSuppress = Math.max(0, state.obsSuppress - 1); }, 0);
        }
      }, 200);
    };

    var obs = new MutationObserver(function (muts) {
      // 收尾写回/固化那一段是我们自己在重写整块 DOM，observer 不参与；
      // 那之后贴吧如果还动这块，下面的逻辑会按 model 补回来。
      if (state.lzlPipeline) return;
      if (state.obsSuppress) return;
      var hitControl = false;
      for (var i = 0; i < muts.length; i++) {
        var added = muts[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n.nodeType !== 1) continue;
          if (n.matches && n.matches(CONTROL_SEL)) hitControl = true;
          if (!hitControl && n.querySelector && n.querySelector(CONTROL_SEL)) hitControl = true;
          // 贴吧晚到的 ajax 可能整个换掉容器，也可能只塞回 5 条首屏（05:01 那次就是后者）。
          // 只要有 model 的楼层里出现任何新增元素，就让这一层按 model 复核一遍——
          // 不再只认 li/容器选择器，否则它换个包装结构我们就看不见了。
          var host = n.closest ? n.closest(S.floor) : null;
          if (host) {
            var pid = floorIds(host).pid;
            if (pid && state.lzlModel.has(pid)) pendingFloors.add(pid);
          }
        }
      }
      if (hitControl) scheduleClean();
      if (pendingFloors.size) {
        var ids = Array.from(pendingFloors);
        pendingFloors.clear();
        setTimeout(function () {
          ids.forEach(function (pid) { renderFloorModel(pid); });
        }, 250);
      }
    });
    try {
      obs.observe(document.body, { childList: true, subtree: true });
      state.lzlObserver = obs;
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 大图被贴吧折成「点击展开，查看完整图片」：图片本身已经存下来了，
   * 但盖在上面的 .replace_tip 提示还在，看起来就像没展开。把提示摘掉、容器放开。
   */
  function unlockCollapsedImages(root) {
    var scope = root || document;
    var n = 0;
    $$('.replace_tip', scope).forEach(function (el) { el.remove(); n++; });
    $$('.replace_div', scope).forEach(function (d) {
      d.style.height = 'auto';
      d.style.maxHeight = 'none';
      d.style.overflow = 'visible';
    });
    return n;
  }

  function finalizeLzl(root) {
    var scope = root || document;
    var floors = $$(S.floor, scope);
    floors.forEach(function (f) {
      var pid = floorIds(f).pid;
      var m = pid ? state.lzlModel.get(pid) : null;
      if (m) {
        // 有 model 的层已经在 renderLzlModel 里写完了，这里只做清理/补说明，
        // 不再用「当前 DOM 条数」重新推断，避免把刚写好的层又判成没补齐。
        if (m.items.length) {
          var cont = lzlContainer(f);
          var ul = lzlUl(cont);
          var wrote = ul ? ul.querySelectorAll(S.lzlItem).length : 0;
          m.wrote = wrote;
          cleanLzlControls(f);
          if (wrote < m.items.length) {
            m.status = 'partial';
            lzlNote(f, '楼中楼写回 ' + wrote + '/' + m.items.length + ' 条（容器被页面替换）');
          }
          return;
        }
        if (m.claim > 0) {
          if (!f.querySelector('.ta-lzl-missing')) markLzlMissing(f, m.claim);
          return;
        }
        hideLzl(f);
        return;
      }
      // 没开「补齐楼中楼」时保留原来的收尾逻辑：清死链、收空框。
      var got = f.querySelectorAll(S.lzlItem).length;
      var claim = lzlClaim(f, got);
      if (got) {
        cleanLzlControls(f);
        if (claim > got) lzlNote(f, '楼中楼 ' + claim + ' 条，只抓到 ' + got + ' 条（页面能点出来的就这些，差额多为已删回复）');
        return;
      }
      if (claim) { markLzlMissing(f, claim); return; }
      if (lzlPending(f)) lzlNote(f, '楼中楼没能展开（原帖页面可见）');
      else hideLzl(f);
    });
    cleanLzlControls(scope);
    recomputeLzlStats();
  }
  /**
   * 删掉「回复(42)」「还有20条回复，点击查看」「收起回复」这类静态存档里点了没反应的死链。
   * 以前收完楼中楼不管这些，页面上就留下一条「还有20条回复，点击查看」——
   * 保存成静态页之后它是个死链，看起来像没展开。
   */
  function cleanLzlControls(root) {
    if (!root) return 0;
    var n = 0;
    $$('a.lzl_link_unfold, .lzl_link_fold, .lzl_more, .j_lzl_more, li.lzl_li_pager, .lzl_li_pager', root)
      .forEach(function (el) { el.remove(); n++; });
    $$('a, span', root).forEach(function (el) {
      if (el.closest && el.closest('li.lzl_single_post, .lzl_content_main, .d_post_content')) return;
      var t = normText(el.textContent);
      if (!t || t.length > 40) return;
      if (/^还有\d+条?(?:回复|评论)[，,]?(点击查看)?$/.test(t) ||
          /^收起回复$|^收起$/.test(t) ||
          /^回复[（(]\d+[)）]$/.test(t)) {
        el.remove();
        n++;
      }
    });
    return n;
  }

  /**
   * 让楼中楼自己长出来：贴吧先在容器里放一个转圈图，等容器进入视口才去请求第一屏。
   * 文档在屏幕外（或楼层在视口外）时，这一步永远不触发，点烂了也是 0 条。
   * 只负责滚过去 + 等，点击交给 expandLzl。
   */
  async function wakeLzl(floorEl, bag, claim) {
    if (!floorEl) return;
    // 连「有几条」都不知道、容器里也没有转圈图的层，多半本来就没人回复，别为它白等 4 秒
    if (!claim && !hasLzlLoading(floorEl)) return;
    if (!hasLzlLoading(floorEl) && !lzlPending(floorEl)) return;
    var doc = floorEl.ownerDocument || document;
    var win = doc.defaultView || window;
    try { floorEl.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch (e) { /* 忽略 */ }
    // scrollIntoView 在 iframe 里只动 iframe 自己，顺手按绝对位置再稳一下
    try {
      var top = floorEl.getBoundingClientRect().top + win.scrollY;
      win.scrollTo(0, Math.max(0, top - win.innerHeight / 2));
    } catch (e) { /* 忽略 */ }
    await sleep(120);
    // 滚进视口后通常 200~600ms 就出第一屏，2.5 秒还没动静基本就是这层没人回复
    await waitForOk(function () { harvestLzl(floorEl, bag); return bag.size > 0; }, 2500, 120);
  }

  /**
   * 补齐单个楼层的楼中楼。抓取阶段只返回数据，不写最终 DOM：
   *   { claim, got, ok, status:'complete'|'partial'|'unknown'|'empty',
   *     total, source:'api'|'click'|'none', items:[li...], apiStatus }
   * 这样贴吧自己的 ajax 无论什么时候回来，都不会和我们的最终渲染抢同一个容器。
   */
  async function ensureLzl(doc, floorEl, interactive) {
    if (interactive === undefined) interactive = true;
    var res = {
      claim: 0, got: 0, ok: true, status: 'empty', total: null,
      source: 'none', items: [], apiStatus: ''
    };
    var cont = lzlContainer(floorEl);
    // 容器类名没命中但有条目：退到楼中楼外层，别把有内容的层当「没人回复」
    if (!cont && floorEl.querySelector(S.lzlItem)) cont = lzlWrap(floorEl);
    if (!cont) return res;

    var bag = new Map();
    harvestLzl(floorEl, bag);
    var pageClaim = lzlClaim(floorEl, bag.size);
    var claim = pageClaim;
    var serverTotal = null;
    var apiStatus = '';
    var apiSuspect = false;

    // 0) 接口不再依赖 interactive：fetch 回来的页面没有脚本，但 data-field 里的
    //    tid/pid 仍然够用。旧代码在这里把整页 fetch 页的楼中楼全降级成第一屏，是长贴缺口的主因之一。
    var apiWanted = claim > 0 || bag.size > 0;
    if (lzlApiSkip > 0 && apiWanted) lzlApiSkip--;
    var wantApi = settings.lzlApi !== false && !lzlApiSkip && apiWanted;
    // 接口翻到短页/空页才算拿到定论；没定论时页面自称的条数不能当完整依据。
    var apiAuthoritative = false;
    if (wantApi) {
      // 首轮也带 _= 破缓存：撞上 CDN 的陈旧副本时接口会安静地少给几条，
      // 而那几行还会被当成「服务器就这么多」，整层就这么静默截断了。
      var api = await fetchLzlApi(floorEl, claim, true);
      if (api) {
        apiStatus = api.status;
        res.source = 'api';
        api.nodes.forEach(function (node) {
          var key = lzlKey(node);
          if (!bag.has(key)) bag.set(key, node);
        });
        if (api.total != null) {
          serverTotal = api.total;
          claim = api.total;
        }
        if (api.exhausted) {
          // 服务器翻到空页/短页：这才是权威总数，页面文案偏大时以它为准。
          serverTotal = bag.size;
          claim = bag.size;
          apiAuthoritative = true;
          // 接口给的比页面声称的少：可能真是删了/隐藏了，也可能只是这份响应旧了。
          // 冲突时才多要一次（带 _=），两次取大；两次都少就认，不再反复点展开。
          if (pageClaim > bag.size) {
            var again = await fetchLzlApi(floorEl, Math.max(pageClaim, bag.size), true);
            if (again && again.nodes.length) {
              again.nodes.forEach(function (node) {
                var key = lzlKey(node);
                if (!bag.has(key)) bag.set(key, node);
              });
              if (again.exhausted) {
                serverTotal = bag.size;
                claim = bag.size;
              } else if (again.total != null) {
                serverTotal = again.total;
                claim = again.total;
              }
            } else if (!again || again.status === 'blocked' || again.status === 'error') {
              // 页面说 7、接口给 5，复核又被挡：多半是接口那边旧了，不能当定论。
              // 标成「没走通」，交给收尾重试，别静默按 5 条收尾。
              apiSuspect = true;
            }
          }
        }
      }
    }
    if (settings.lzlApi !== false && pageClaim > 0 && !apiAuthoritative) apiSuspect = true;

    // 一条都没有、容器里还在转圈：先滚到可见处等它自己请求第一屏。
    // fetch 页没有脚本，滚了也没用，只在 interactive 时做。
    if (interactive && !bag.size && apiStatus !== 'empty' &&
        apiStatus !== 'blocked' && apiStatus !== 'error') {
      await wakeLzl(floorEl, bag, claim);
      if (bag.size) claim = Math.max(claim, lzlClaim(floorEl, bag.size));
    }

    if (!claim && !bag.size) {
      res.claim = 0;
      res.got = 0;
      res.status = 'empty';
      res.ok = true;
      res.items = [];
      return res;
    }

    if (bag.size < claim && interactive && apiStatus !== 'blocked' &&
        apiStatus !== 'error' && (apiStatus !== 'empty' || bag.size > 0)) {
      // 接口试过（ok/empty/partial）或正处在跳层期，还缺口时点击最多给 3 秒；
      // 只有用户明确关掉接口才给 9 秒，别让一层拖 9 秒。
      await expandLzl(floorEl, bag, claim, (apiStatus || lzlApiSkip > 0) ? 3000 : 9000);
      // 展开过程中文案会变，再读一次（有的层一开始根本不报数）
      claim = Math.max(claim, lzlClaim(floorEl, bag.size));
    }
    if (!claim) claim = bag.size;

    var got = bag.size;
    var status;
    if (serverTotal != null) {
      claim = serverTotal;
      // 条数够、但接口没拿到定论（首轮短页 + 复核被挡）：不判 complete，留给收尾重试。
      status = got >= serverTotal ? (apiSuspect ? 'unknown' : 'complete') : 'partial';
    } else if (got >= claim) {
      // 条数够、但接口没拿到定论：页面首屏可能本来就短（页面自己也只认这几条），
      // 这时不能判 complete，留给收尾重试；也不加「只抓到」提示，避免误报。
      status = apiSuspect ? 'unknown' : 'complete';
    } else if (got > 0) {
      status = 'partial';
    } else {
      status = 'unknown';
    }

    res.claim = Math.max(claim, got);
    res.got = got;
    res.total = serverTotal;
    res.status = status;
    res.ok = status === 'complete';
    res.source = res.source === 'none' && got ? 'click' : res.source;
    res.items = Array.from(bag.values());
    res.apiStatus = apiStatus;
    res.apiSuspect = apiSuspect;
    return res;
  }

  /** 把收齐的条目按顺序拼回 ul；分页器、死链一律删掉 */
  function finishLzl(cont, bag, floorEl) {
    if (!bag.size) return false;
    // 等接口、等 ajax 的这段时间里，贴吧有可能把整个 lzl 容器换掉；
    // 旧引用会挂在一个已经脱离文档的节点上——写完等于写进了虚空，页面上还是空的。
    // 所以每次写之前重新拿容器，写完后只核对「目标 ul」里的条数。
    for (var attempt = 0; attempt < 3; attempt++) {
      var fresh = floorEl ? lzlContainer(floorEl) : null;
      if (!fresh || !fresh.isConnected) fresh = (cont && cont.isConnected) ? cont : fresh;
      if (!fresh || !fresh.isConnected) return false;
      cont = fresh;
      // 贴吧用 .core_reply div.hideLzl{background:#FFF} 把折叠态压成白底；
      // 条目已经写回来了，这个类必须去掉，否则长贴里接口补的楼中楼会变成一块白板。
      if (cont.classList) cont.classList.remove('hideLzl');
      if (/display\s*:\s*none/i.test(cont.getAttribute('style') || '')) cont.style.display = '';
      var ul = lzlUl(cont);
      var doc = cont.ownerDocument || document;
      var contIsContent = !!(cont.classList && cont.classList.contains('core_reply_content'));
      if (!ul) {
        // 容器还在但没有 ul（新版结构偶尔如此）：补一个，别把条目丢掉。
        // 必须补在 .core_reply_content 里；贴吧的 .core_reply_content li{padding-top:10px}
        // 和 padding:4px 15px 14px 都挂在这个包装层上，少了它每行会挤在一起。
        if (contIsContent) {
          ul = doc.createElement('ul');
          ul.className = 'j_lzl_m_w';
          cont.appendChild(ul);
        } else {
          var wrap = cont.querySelector('.core_reply_content');
          if (!wrap) {
            wrap = doc.createElement('div');
            wrap.className = 'j_lzl_c_b_a core_reply_content';
            var bottom = cont.querySelector('.core_reply_border_bottom');
            if (bottom) cont.insertBefore(wrap, bottom); else cont.appendChild(wrap);
          }
          ul = doc.createElement('ul');
          ul.className = 'j_lzl_m_w';
          wrap.appendChild(ul);
        }
      } else if (ul.parentNode === cont && !contIsContent) {
        // 旧代码把 ul 直接挂在 .core_reply_wrapper 下，丢了 core_reply_content 的 padding。
        var wrap2 = cont.querySelector('.core_reply_content');
        if (!wrap2) {
          wrap2 = doc.createElement('div');
          wrap2.className = 'j_lzl_c_b_a core_reply_content';
          cont.insertBefore(wrap2, ul);
        }
        wrap2.appendChild(ul);
      }
      // ul 里除了要保留的条目全清掉：旧的第一屏条目、贴吧的 loading 占位、分页器都在这里
      Array.prototype.slice.call(ul.children).forEach(function (n) { n.remove(); });
      var frag = (ul.ownerDocument || document).createDocumentFragment();
      bag.forEach(function (node) { frag.appendChild(node); });
      ul.appendChild(frag);
      cont.style.maxHeight = 'none';
      cont.style.overflow = 'visible';
      cont.style.minHeight = '0';
      ul.style.display = '';
      // 只认目标 ul：以前数整层所有 S.lzlItem，别的容器里有旧条目就会误判成功。
      if (ul.querySelectorAll(S.lzlItem).length >= bag.size) return true;
      cont = null;                       // 没写进去（容器又被换了）→ 再来一次
    }
    return false;
  }

  // ---------------------------------------------------------------- 楼中楼固化（v1.0.2.1）

  /**
   * 写回完成后，把这块楼中楼从贴吧手里摘出来。
   *
   * 贴吧的楼中楼 ajax 是按 `j_lzl_*` 钩子类和容器 `data-field` 里的 pid 找目标的：
   * 钩子还在，它随时能把我们写好的 7 条重刷回它自己首屏的 5 条
   * （2026-12-4 05:01 那份存档就是这么丢的：接口拿到 7 条、DOM 也写进 7 条，
   *  几十毫秒后贴吧又渲了一次，只剩首屏 5 条，还塞了个空的 lzl_post_hidden）。
   *
   * 这里把钩子类换成无前缀的同名类（j_lzl_m_w → lzl_m_w），删掉 lzl_hidden_* 这类 id
   * 和容器上的 data-field，再用副本替换原节点：它按类名查不到，拿着旧引用也只能
   * 往已经卸载的节点里写。样式类（core_reply_content / lzl_single_post / lzl_cnt）原样保留。
   */
  function stripLzlHooks(root) {
    var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
    all.forEach(function (el) {
      var cls = el.getAttribute && el.getAttribute('class');
      if (cls && /(^|\s)j_lzl/.test(cls)) {
        el.setAttribute('class', cls.split(/\s+/).filter(Boolean).map(function (c) {
          return /^j_lzl/.test(c) ? c.replace(/^j_/, '') : c;
        }).join(' '));
      }
      var id = el.getAttribute && el.getAttribute('id');
      if (id && /^lzl_(hidden|container)/.test(id)) el.removeAttribute('id');
      if (el.tagName === 'UL' && !el.children.length &&
          /(^|\s)(lzl_post_hidden|sf-hidden)(\s|$)/.test(el.getAttribute('class') || '')) {
        el.remove();                      // 贴吧自己塞的空「隐藏回复」容器
      }
    });
    var df = root.getAttribute && root.getAttribute('data-field');
    if (df && /["']pid["']\s*:/.test(df)) root.removeAttribute('data-field');
  }

  /**
   * 冻结一层：钩子摘掉 + 换节点。重复调用安全。
   * 已经换过节点的（data-ta-frozen）直接就地摘钩子——修复写回时新塞进去的条目
   * 是从接口 HTML 克隆来的，自带 j_lzl_s_p 之类的钩子，得再摘一遍。
   */
  function freezeLzlBlock(floorEl) {
    var cont = lzlContainer(floorEl);
    if (!cont || !cont.parentNode) return false;
    var wrap = lzlWrap(floorEl);
    if (cont.getAttribute('data-ta-frozen')) {
      try { if (wrap) stripLzlHooks(wrap); else stripLzlHooks(cont); } catch (e) { /* 忽略 */ }
      return false;
    }
    var clone;
    try { clone = cont.cloneNode(true); } catch (e) { return false; }
    clone.setAttribute('data-ta-frozen', '1');
    try { stripLzlHooks(clone); } catch (e) { /* 保底：钩子没摘干净也要把内容换上 */ }
    try { cont.parentNode.replaceChild(clone, cont); } catch (e) { return false; }
    // 容器外的兄弟节点也带钩子（j_lzl_editor_container / j_lzl_r），一并摘掉
    try { if (wrap) stripLzlHooks(wrap); } catch (e) { /* 忽略 */ }
    return true;
  }

  /** 冻结所有有 model 的楼层 */
  function freezeAllLzl() {
    var n = 0;
    allFloors(document).forEach(function (f) {
      var pid = floorIds(f).pid;
      if (!pid || !state.lzlModel.has(pid)) return;
      if (freezeLzlBlock(f)) n++;
    });
    return n;
  }

  /**
   * 按 model 复核每层实际写进 DOM 的条数，少了就按 model 补回。
   * 事件驱动：只在收尾复核和 observer 命中时调用，不定时轮询、不 sleep。
   */
  function verifyLzlDom(reason) {
    var fixed = [];
    allFloors(document).forEach(function (f) {
      var pid = floorIds(f).pid;
      var m = pid ? state.lzlModel.get(pid) : null;
      if (!m || !m.items.length) return;
      var ul = lzlUl(lzlContainer(f));
      var cur = ul ? ul.querySelectorAll(S.lzlItem).length : 0;
      if (cur >= m.items.length) { m.wrote = cur; return; }
      renderFloorModel(pid, true);
      var ul2 = lzlUl(lzlContainer(f));
      var now = ul2 ? ul2.querySelectorAll(S.lzlItem).length : 0;
      m.wrote = now;
      if (now > cur) fixed.push(m.no + '：' + cur + '→' + now);
    });
    if (fixed.length) {
      recomputeLzlStats();
      log((reason || '复核') + '：' + fixed.length + ' 层楼中楼被页面重渲染，已按 model 恢复（' +
        fixed.join('，') + '）', 'warn');
    }
    return fixed.length;
  }

  // ---------------------------------------------------------------- 楼中楼模型 / 最终渲染

  /**
   * 接口返回的 li 里没有画粉丝徽章，只把数据留在 .lzl_cnt 的 data-field.iconArr 里。
   * 只补这个图标，不动正文/时间/头像的排版——那部分必须保持贴吧原样。
   * 结构用贴吧自己的 .pre_icon_wrap + .icon_tbworld，而不是自定义 img。
   */
  function normalizeLzlNode(node) {
    var cnt = node.querySelector('.lzl_cnt');
    if (!cnt || cnt.querySelector('.pre_icon_wrap .icon_tbworld, .ta-lzl-badge')) return node;
    var df = looseField(cnt.getAttribute('data-field'));
    var icon = df && df.iconArr && df.iconArr.level;
    var src = icon && icon.pic_url;
    if (!src) return node;
    src = String(src).replace(/^http:\/\//i, 'https://');

    var wrap = document.createElement('div');
    wrap.className = 'pre_icon_wrap pre_icon_wrap_theme1';
    var a = document.createElement('a');
    a.className = 'icon_tbworld';
    a.href = 'https://tieba.baidu.com/tbmall/tshow';
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = '粉丝等级';
    a.style.cssText = 'display:inline-block;background-size:contain;background-repeat:no-repeat;background-position:center;';
    a.style.backgroundImage = 'url("' + src.replace(/"/g, '%22') + '")';
    wrap.appendChild(a);

    var at = cnt.querySelector('.at');
    if (at && at.parentNode === cnt) cnt.insertBefore(wrap, at);
    else cnt.insertBefore(wrap, cnt.firstChild);
    return node;
  }

  /** 把 iframe 文档里的节点克隆到主文档，后面统一渲染 */
  function cloneLzlNode(node) {
    if (!node) return null;
    var c = null;
    try { c = document.importNode(node, true); } catch (e) {
      try { c = node.cloneNode(true); } catch (e2) { return null; }
    }
    if (!c) return null;
    try { return normalizeLzlNode(c); } catch (e) { return c; }
  }

  /** 抓取阶段结束：把一层的结果存进 state.lzlModel，不碰最终 DOM */
  function recordLzlModel(floorEl, res) {
    var ids = floorIds(floorEl);
    if (!ids.pid) return;
    var items = [];
    (res.items || []).forEach(function (n) {
      var c = cloneLzlNode(n);
      if (c) items.push(c);
    });
    var keys = new Set();
    items.forEach(function (n) { keys.add(lzlKey(n)); });
    var claim = res.total != null ? res.total : Math.max(res.claim || 0, items.length);
    var status = res.status || (items.length ? 'partial' : 'empty');
    if (status === 'complete' && items.length < claim) status = 'partial';
    state.lzlModel.set(ids.pid, {
      pid: ids.pid,
      no: ids.no,
      pn: res.pn || 0,
      floorEl: floorEl,
      claim: Math.max(claim, items.length),
      total: res.total,
      status: status,
      apiStatus: res.apiStatus || '',
      apiSuspect: !!res.apiSuspect,
      source: res.source || 'none',
      items: items,
      keys: keys
    });
  }

  /** 用 model 重算账本；收尾的 summary / 自动隐藏 / 诊断都只认这一份 */
  function recomputeLzlStats() {
    var claim = 0, got = 0, missing = [];
    state.lzlModel.forEach(function (m) {
      var c = m.total != null ? m.total : Math.max(m.claim || 0, m.items.length);
      // 写回失败/被页面替换时，按实际写进目标 ul 的条数算，不能拿内存里的 items 冒充。
      var g = m.wrote != null ? m.wrote : m.items.length;
      claim += c;
      got += g;
      if (g < c) {
        missing.push({
          pn: m.pn, no: m.no, pid: m.pid, claim: c, got: g,
          status: m.status, apiStatus: m.apiStatus
        });
      }
    });
    state.stats.lzlClaim = claim;
    state.stats.lzlGot = got;
    state.stats.lzlMissing = missing;
  }

  /**
   * 收尾一次性写回所有楼中楼。
   * 这是 v4 的核心：抓取阶段可以随便 await、容器可以随便被贴吧换；
   * 到这一步才按 model 重新建内容，写完之后的晚到 ajax 只会写进它自己的旧节点。
   */
  function renderLzlModel() {
    var rendered = 0, notes = 0;
    allFloors(document).forEach(function (f) {
      var pid = floorIds(f).pid;
      var m = pid ? state.lzlModel.get(pid) : null;
      if (!m) return;
      var cont = lzlContainer(f);
      if (!cont) return;
      var claim = m.total != null ? m.total : Math.max(m.claim || 0, m.items.length);

      if (m.items.length) {
        var bag = new Map();
        m.items.forEach(function (n, i) {
          var c = cloneLzlNode(n);
          // 这里不能用 lzlKey 去重：m.items 已经是去重后的结果，再用
          // 脱离楼层的克隆节点算一次键，可能把两条不同 pid、但正文相同的回复合并掉。
          if (c) bag.set('i' + i, c);
        });
        if (!finishLzl(cont, bag, f)) log('第 ' + m.no + ' 楼楼中楼写入失败（容器被替换）', 'warn');
        var wroteCont = lzlContainer(f);
        var wroteUl = lzlUl(wroteCont);
        m.wrote = wroteUl ? wroteUl.querySelectorAll(S.lzlItem).length : 0;
        if (m.wrote < m.items.length) m.status = 'partial';
        revealLzl(f);
        cleanLzlControls(f);
        stripLzlLoading(cont);
        if (m.status !== 'complete' && claim > m.items.length) {
          lzlNote(f, '楼中楼 ' + claim + ' 条，只抓到 ' + m.items.length + ' 条' +
            (m.apiStatus ? '（接口 ' + m.apiStatus + '）' : '') + '，差额多为已删回复或风控');
          notes++;
        }
        rendered++;
        return;
      }

      if (claim > 0) {
        markLzlMissing(f, claim);
        notes++;
      } else {
        hideLzl(f);
      }
    });
    recomputeLzlStats();
    log('楼中楼：写回 ' + rendered + ' 层' + (notes ? '，' + notes + ' 层有缺口' : ''));
  }

  /**
   * observer / 复核兜底：贴吧晚到 ajax 把容器换掉或重刷掉条目后，按 model 恢复这一层。
   * force=true 时跳过 obsSuppress（收尾复核用：那时候的抑制计数是清理定时器留下的，
   * 不能因为它就不修）。
   */
  function renderFloorModel(pid, force) {
    if (state.obsSuppress && !force) return;
    var m = state.lzlModel.get(pid);
    if (!m || !m.floorEl || !m.floorEl.isConnected || !m.items.length) return;
    var cont = lzlContainer(m.floorEl);
    if (!cont) return;
    var cur = cont.querySelectorAll(S.lzlItem).length;
    if (cur >= m.items.length && !findLzlMore(m.floorEl)) return;
    var bag = new Map();
    m.items.forEach(function (n, i) {
      var c = cloneLzlNode(n);
      if (c) bag.set('i' + i, c);
    });
    state.obsSuppress++;
    try {
      finishLzl(cont, bag, m.floorEl);
      var wroteCont = lzlContainer(m.floorEl);
      var wroteUl = lzlUl(wroteCont);
      m.wrote = wroteUl ? wroteUl.querySelectorAll(S.lzlItem).length : 0;
      revealLzl(m.floorEl);
      cleanLzlControls(m.floorEl);
      stripLzlLoading(cont);
      freezeLzlBlock(m.floorEl);        // 修完立刻重新固化，别给贴吧再刷一次的机会
      if (m.wrote > cur && (state.lzlRepairLog || 0) < 6) {
        state.lzlRepairLog = (state.lzlRepairLog || 0) + 1;
        log('复核：第 ' + m.no + ' 楼楼中楼被页面重渲染（' + cur + '→' + m.wrote +
          '），已按 model 恢复', 'warn');
      }
    } finally {
      setTimeout(function () { state.obsSuppress = Math.max(0, state.obsSuppress - 1); }, 0);
    }
  }

  /**
   * 收尾重试：只对 model 里「有缺口」的层再打一次接口（最多 10 层）。
   * 不在这里做点击展开——点击是活 DOM 操作，放到最终渲染之后只会再次制造竞态。
   */
  async function retryIncompleteLzl() {
    if (!settings.expandLzl || settings.lzlApi === false || state.stop) return;
    var pending = [];
    state.lzlModel.forEach(function (m) {
      // 老情况：条数就不够；新情况：条数看着够，但接口没拿到定论，可能被页面首屏骗了。
      if (m.status === 'unknown' || (m.status !== 'complete' && m.claim > m.items.length)) pending.push(m);
    });
    // 接口没走通的层排前面：它们看着完整，其实最可能藏着缺口。
    pending.sort(function (a, b) { return (b.apiSuspect ? 1 : 0) - (a.apiSuspect ? 1 : 0); });
    pending = pending.slice(0, 12);
    if (!pending.length) return;
    await sleep(800);
    var fixed = 0;
    for (var i = 0; i < pending.length && !state.stop; i++) {
      var m = pending[i];
      if (!m.floorEl || !m.floorEl.isConnected) continue;
      var api = await fetchLzlApi(m.floorEl, Math.max(m.claim, m.items.length), true);
      if (!api) break;
      var added = 0;
      (api.nodes || []).forEach(function (n) {
        var c = cloneLzlNode(n);
        if (!c) return;
        var k = lzlKey(c);
        if (m.keys.has(k)) return;
        m.keys.add(k);
        m.items.push(c);
        added++;
      });
      if (added) fixed++;
      m.apiStatus = api.status;
      if (api.total != null) {
        m.total = api.total;
        m.claim = Math.max(m.items.length, api.total);
      }
      if (api.exhausted) {
        m.apiSuspect = false;
        m.status = m.items.length >= m.claim ? 'complete' : 'partial';
      } else if (api.status === 'blocked' || api.status === 'error') {
        m.status = 'partial';
        m.apiSuspect = true;
        break;
      } else {
        m.status = m.items.length >= m.claim ? 'complete' : 'partial';
      }
    }
    if (fixed) log('接口重试：补回 ' + fixed + ' 层', 'ok');
    recomputeLzlStats();
  }

  /**
   * 清掉楼中楼里的“转圈圈”占位。
   * 贴吧的 ajax 没回来时，容器里会一直躺着一个 loading 图标；一旦被存进存档就是一个死圈。
   */
  var LZL_LOADING_SEL = '.j_lzl_loading, .lzl_loading, .lzl_loading_wrap, .j_lzl_loading_wrap, .j_lzl_loading_gif, ' +
    '.lzl_loading_gif, .loading_reply, .j_loading, .loading-icon';

  function stripLzlLoading(root) {
    var scope = root || document;
    var n = 0;
    $$(LZL_LOADING_SEL, scope).forEach(function (el) { el.remove(); n++; });
    $$('img', scope).forEach(function (im) {
      // 头像区一律不碰：曾经把匿名头像当 loading 图标删掉，存档里变成破图
      if (im.closest && im.closest('.d_author, .p_author, .lzl_author, .core_reply_bg, .userinfo')) return;
      var src = im.getAttribute('src') || '';
      var cls = im.getAttribute('class') || '';
      if (/loading\.(gif|png|svg)|spinner|ajax-loader/i.test(src) ||
          /(^|\s)(loading|spinner|ajax-loader)(\s|$)/i.test(cls)) {
        im.remove(); n++;
      }
    });
    return n;
  }

  /** 容器里还有没有“正在加载”的转圈图标 */
  function hasLzlLoading(root) {
    return $$(LZL_LOADING_SEL, root || document).length > 0;
  }

  // ---------------------------------------------------------------- 头像

  /*
   * 楼中楼头像（有时楼层头像也一样）在 DOM 里是 1px 占位：
   *   <img src="data:," style="position:absolute;top:0;width:1px!important">
   * 真实地址由贴吧自己的懒加载 JS 在元素进入视口时才填进 src。
   * 翻页抓取用的 iframe 是离屏的，那段 JS 不触发，于是存下来就是空白/灰块。
   * 好在同一个 li 的 data-field 里有 portrait，可以拼回头像地址；
   * 拼出来的地址先用 Image 试探一下，取不到就不动，宁可留白也别留破图。
   */
  var AVATAR_URL = 'https://himg.bdimg.com/sys/portrait/item/';
  var avatarCache = new Map();   // portrait -> true（只缓存成功；失败短期重试）
  var avatarFail = new Map();    // portrait -> 最近一次失败时间
  var avatarDead = 0;            // 连续失败批次数：真断网时别无限等
  var avatarStopLogged = false;
  var AVATAR_DEAD_LIMIT = 24;

  /** src 是不是 1px 透明占位 / 还没填 */
  function isPlaceholderImg(im) {
    var s = im.getAttribute('src') || '';
    if (!s) return true;
    if (/^data:,\s*$/.test(s)) return true;
    if (/^data:image\/(gif|png);base64,[A-Za-z0-9+/=]{0,160}$/.test(s) && s.length < 220) return true;
    // SingleFile 给「没加载出来的 img」写的是全透明 svg：data:image/svg+xml,<svg ...><rect fill-opacity="0"/></svg>
    if (/^data:image\/svg\+xml/i.test(s)) {
      if (/fill-opacity\s*=\s*["']?0|opacity\s*=\s*["']?0/i.test(s)) return true;
      if (s.length < 400) return true;
      return false;
    }
    if (/loading\.(gif|png|svg)|spinner|placeholder|blank\./i.test(s)) return true;
    // 贴吧的头像也是懒加载：没水化之前 src 是「默认头像」head_80.jpg 这种，看着就是灰剪影
    if (/\/img\/head_\d+\.(jpe?g|png)/i.test(s)) return true;
    if (/default_avatar|noavatar/i.test(s)) return true;
    if (/width\s*:\s*1px/i.test(im.getAttribute('style') || '')) return true;
    return false;
  }

  /** 头像所在区块：只碰作者头像，别把正文里的表情、配图当成占位 */
  var AVATAR_AREA_SEL = '.p_author_face, .p_author, .d_author, .lzl_author, .j_user_card, .userinfo, .core_reply_bg';

  /** 从附近几层 data-field 里抠 portrait（楼中楼 li 里就带着它） */
  function portraitOf(im) {
    var node = im;
    for (var hop = 0; hop < 4 && node; hop++) {
      var df = looseField(node.getAttribute ? node.getAttribute('data-field') : '');
      if (df.portrait) return cleanPortrait(df.portrait);
      // 楼层作者头像外面那圈 .j_user_card 里，portrait 放在 id 上，长这样：tb.1.e1b3c3fb.xxx?t=1792329955
      if (df.id && /^tb\./.test(String(df.id))) return cleanPortrait(df.id);
      node = node.parentElement;
    }
    // 再退一步：楼层自己的 data-field 里有 author.portrait
    var floorEl = im.closest ? im.closest(S.floor) : null;
    if (floorEl) {
      var fd = looseField(floorEl.getAttribute('data-field'));
      if (fd.author && fd.author.portrait) return cleanPortrait(fd.author.portrait);
    }
    return '';
  }

  /**
   * portrait 常常带着缓存参数（`tb.1.72199bd1.xxx?t=1456558966`），
   * 直接拼进 /sys/portrait/item/ 会 404——必须把问号后面的部分切掉。
   */
  function cleanPortrait(p) {
    return String(p || '').split('?')[0].split('&')[0].trim();
  }

  function probeImage(url) {
    return new Promise(function (resolve) {
      var im = new Image();
      var to = setTimeout(function () { im.onload = im.onerror = null; resolve(false); }, 2500);
      im.onload = function () {
        clearTimeout(to);
        resolve(im.naturalWidth > 2 && im.naturalHeight > 2);
      };
      im.onerror = function () { clearTimeout(to); resolve(false); };
      im.src = url;
    });
  }

  /**
   * 把 1px 占位头像换成真头像，返回修好的个数。
   * 一层楼里楼中楼可能有几十条，串行一个个试会很慢，所以先查缓存、再每批 6 个并行探。
   */
  async function restoreAvatars(root) {
    if (!root) return 0;
    if (avatarDead >= AVATAR_DEAD_LIMIT) {
      if (!avatarStopLogged) {
        log('头像探测连续失败 ' + AVATAR_DEAD_LIMIT + ' 批，先停止本轮探测；剩下一批占位会保留', 'warn');
        avatarStopLogged = true;
      }
      return 0;
    }
    var imgs = [];
    $$('img', root).forEach(function (im) {
      if (!im.closest || !im.closest(AVATAR_AREA_SEL)) return;
      if (isPlaceholderImg(im)) imgs.push(im);
    });
    if (!imgs.length) return 0;

    var jobs = [];
    imgs.forEach(function (im) {
      var p = portraitOf(im);
      if (!p || p.length > 90 || /[\s\/]/.test(p)) return;
      var cached = avatarCache.get(p);
      if (cached === false) {
        // 旧版把一次失败永久记成 false，一次抖动就能让整趟后续头像全灰。
        // 现在失败只冷却 60 秒，下一轮/下一次运行还会再试。
        if (Date.now() - (avatarFail.get(p) || 0) < 60000) return;
        cached = undefined;
      }
      jobs.push({ im: im, portrait: p, url: AVATAR_URL + p, ok: cached });
    });
    if (!jobs.length) return 0;

    // 不再只修文档里前 60 个占位；长贴 133 个占位时后面的层也要轮到。
    var todo = jobs.filter(function (j) { return j.ok === undefined; });
    for (var i = 0; i < todo.length; i += 6) {
      if (state.stop || avatarDead >= AVATAR_DEAD_LIMIT) break;
      var chunk = todo.slice(i, i + 6);
      var flags = await Promise.all(chunk.map(function (j) { return probeImage(j.url); }));
      var anyOk = false;
      flags.forEach(function (f, k) {
        chunk[k].ok = f;
        if (f) {
          avatarCache.set(chunk[k].portrait, true);
          avatarFail.delete(chunk[k].portrait);
          anyOk = true;
        } else {
          avatarFail.set(chunk[k].portrait, Date.now());
        }
      });
      avatarDead = anyOk ? 0 : avatarDead + 1;
    }

    var fixed = 0;
    jobs.forEach(function (j) {
      if (!j.ok) return;
      j.im.setAttribute('src', j.url);
      if (j.im.getAttribute('loading')) j.im.removeAttribute('loading');
      // 占位用的 1px 尺寸要一起撤掉，不然真图也只显示 1px
      var st = j.im.getAttribute('style');
      if (st) j.im.setAttribute('style', st.replace(/(^|;)\s*(width|height)\s*:[^;]*/gi, ''));
      fixed++;
    });
    return fixed;
  }

  // ---------------------------------------------------------------- 加载其它页

  /**
   * 把 iframe 里的懒加载图喂出来。
   * 贴吧的头像/正文图是“进入视口才填 src”的，光把 iframe 放进视口还不够——
   * 元素本身在 iframe 自己的视口外，所以这里滚一遍，再顺手把 loading="lazy" 摘掉。
   */
  async function primeImages(doc) {
    try {
      $$('img', doc).forEach(function (im) {
        // loading="lazy" 在隐藏容器里永远不会加载，直接拆掉改成 eager
        if (im.getAttribute('loading')) im.removeAttribute('loading');
        try { im.loading = 'eager'; } catch (e) { /* 忽略 */ }
      });
      fixLazyImages(doc);
      var win = doc.defaultView;
      var h = 0;
      try {
        h = Math.max(doc.documentElement ? doc.documentElement.scrollHeight : 0,
          doc.body ? doc.body.scrollHeight : 0);
      } catch (e) { h = 0; }
      var cap = Math.min(h || 0, 24000);
      for (var y = 0; y < cap && !state.stop; y += 800) {
        try { win.scrollTo(0, y); } catch (e) { /* 忽略 */ }
        await sleep(70);
      }
      try { win.scrollTo(0, 0); } catch (e) { /* 忽略 */ }
      // 再给图片一点时间：SingleFile 只会存「已经加载好」的 img，
      // 这会儿还没 complete 的，存下来就是一个透明 svg 占位。
      await waitFor(function () {
        var imgs = $$('img', doc);
        for (var i = 0; i < imgs.length; i++) {
          var im = imgs[i];
          if (im.getAttribute('src') && !im.complete && (!im.getAttribute('data-src'))) return false;
        }
        return true;
      }, 6000, 200);
    } catch (e) { /* 忽略 */ }
  }

  /**
   * 用沙箱 iframe 加载 pn 页，等楼层渲染出来再返回。
   * sandbox 关键：allow-same-origin（同源可读写 DOM、带 cookie）+ allow-scripts（跑贴吧自己的 JS），
   * 但不给 allow-top-navigation，广告脚本无法把主页面顶走。
   * 位置：以前放在 left:-20000px + opacity:0，整个 iframe 在视口外，
   * 于是贴吧的懒加载（头像、楼中楼）永远不触发——「后面的头像/楼中楼没加载」就是它。
   * 现在摆在视口里，靠近乎全透明 + pointer-events:none + 负 z-index 让它不可见、不可点。
   */
  /** 百度安全验证是人工关卡，脚本不尝试绕过；抛这个错误让主流程停下来。 */
  function securityError(msg) {
    var e = new Error(msg || '百度安全验证');
    e.security = true;
    return e;
  }

  /** 页面标题/正文是否已经是百度安全验证页 */
  function isSecurityDoc(d) {
    if (!d) return false;
    var title = (d.title || '').trim();
    if (/百度安全验证|安全验证/.test(title)) return true;
    var text = d.body ? String(d.body.textContent || '').slice(0, 800) : '';
    return /百度安全验证|请完成安全验证/.test(text);
  }

  function loadPageInIframe(pn) {
    return new Promise(function (resolve, reject) {
      var ifr = document.createElement('iframe');
      ifr.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-forms');
      ifr.setAttribute('aria-hidden', 'true');
      ifr.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:1000px;border:0;' +
        'opacity:0.002;pointer-events:none;z-index:-2147483647;background:transparent;';
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        try { ifr.remove(); } catch (e) { /* 忽略 */ }
        reject(new Error('iframe 加载超时（pn=' + pn + '）'));
      }, 30000);

      function done(ok, payload) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ok) resolve(payload);
        else { try { ifr.remove(); } catch (e) { /* 忽略 */ } reject(payload); }
      }

      ifr.addEventListener('load', function () {
        var d;
        try { d = ifr.contentDocument; } catch (e) { return done(false, new Error('无法访问 iframe 文档')); }
        if (!d) return done(false, new Error('iframe 文档为空'));
        if (isSecurityDoc(d)) return done(false, securityError('iframe 里是百度安全验证（pn=' + pn + '）'));
        waitFor(function () { return d.querySelector(S.floor); }, 15000, 150)
          .then(async function () {
            await sleep(200);
            await primeImages(d);
            done(true, { doc: d, iframe: ifr, pn: pn });
          })
          .catch(function () { done(false, new Error('iframe 里没等到楼层（pn=' + pn + '）')); });
      });

      ifr.addEventListener('error', function () { done(false, new Error('iframe 加载失败（pn=' + pn + '）')); });

      ifr.src = pageUrl(pn);
      document.body.appendChild(ifr);
    });
  }

  /** 兜底：直接 fetch 页面 HTML（楼层和首屏楼中楼都在；后续楼中楼由接口补齐） */
  async function fetchPageDoc(pn) {
    var res = await fetch(pageUrl(pn), { credentials: 'include', cache: 'no-store' });
    if (!res.ok) {
      var body = '';
      try { body = await res.text(); } catch (e) { /* 忽略，仅用于判断验证页 */ }
      if (res.status === 403 || /百度安全验证|请完成安全验证/.test(body)) {
        throw securityError('百度安全验证（HTTP ' + res.status + '，pn=' + pn + '）');
      }
      throw new Error('HTTP ' + res.status + '（pn=' + pn + '）');
    }
    var html = await res.text();
    var d = new DOMParser().parseFromString(html, 'text/html');
    if (isSecurityDoc(d)) throw securityError('百度安全验证（页面标题，pn=' + pn + '）');
    if (!d.querySelector(S.floor)) throw new Error('抓回来的页面没有楼层（pn=' + pn + '，可能触发了验证或需要登录）');
    return d;
  }

  /**
   * 抓一页：fetch 优先，iframe 兜底。
   * 老版帖子是服务端渲染，fetch 回来的 HTML 里楼层和首屏楼中楼都在；
   * 不再为了「让贴吧 JS 跑起来」先背 30 秒 iframe 的固定成本。
   * 只有 fetch 被风控/验证页/0 层时，才退回 iframe。
   */
  async function loadPageFast(pn) {
    var t0 = Date.now();
    try {
      var d = await fetchPageDoc(pn);
      return { doc: d, iframe: null, pn: pn, via: 'fetch', ms: Date.now() - t0 };
    } catch (e) {
      if (e && e.security) throw e;   // 百度验证页：交给主流程停下，别再用 iframe 试
      log('第 ' + pn + ' 页 fetch 失败：' + e.message + '，改用 iframe 兜底', 'warn');
    }
    for (var attempt = 1; attempt <= 2; attempt++) {
      try {
        var page = await loadPageInIframe(pn);
        return { doc: page.doc, iframe: page.iframe, pn: pn, via: 'iframe', ms: Date.now() - t0 };
      } catch (e2) {
        if (e2 && e2.security) throw e2;
        log('第 ' + pn + ' 页 iframe 第 ' + attempt + ' 次失败：' + e2.message, 'warn');
        if (attempt < 2) await sleep(800);
      }
    }
    return null;
  }

  /**
   * 只预取 HTML，不建 iframe。
   * 当前页处理楼中楼时，下一页的 fetch 已经在路上；等轮到它时通常只剩几十毫秒。
   * 预取只做 fetch：iframe 会抢贴吧懒加载，两个 iframe 并行反而更慢。
   */
  function prefetchPageDoc(pn) {
    var t0 = Date.now();
    var p = { pn: pn, doc: null, ms: 0, error: null };
    p.promise = fetchPageDoc(pn).then(function (d) {
      p.doc = d;
      p.ms = Date.now() - t0;
      return d;
    }).catch(function (e) {
      p.error = e;
      p.ms = Date.now() - t0;
      return null;
    });
    return p;
  }

  // ---------------------------------------------------------------- 整理主流程

  function newStats() {
    return {
      pagesLoaded: 0,
      pagesFailed: [],      // 整页没拿到的 pn
      pagesFetch: [],       // fetch 成功的 pn
      pagesIframe: [],      // iframe 兜底成功的 pn
      floors: 0,
      lzlClaim: 0,
      lzlGot: 0,
      lzlMissing: [],
      noiseRemoved: 0,
      rangeRemoved: 0,
      msLzl: 0,     // 计时用：楼中楼等待累计
      msAvatar: 0   // 计时用：头像探测累计
    };
  }

  /** 这一层是否值得花时间补楼中楼（按楼层表达式提前跳过，不再抓完整帖再裁） */
  function floorWanted(no, spec) {
    if (!settings.floorRange) return true;
    if (!no) return true;                        // 读不到楼层号时不冒险跳过
    if (settings.keepFirst && no === 1) return true;
    return floorInSpec(no, spec);
  }

  async function processDoc(doc, opts) {
    opts = opts || {};
    var live = !!opts.live;
    var iframe = opts.iframe || null;
    var spec = opts.spec || parseFloorSpec(settings.floorRange);
    var floors = allFloors(doc);
    var fresh = floors.filter(function (f) { return !state.seen.has(f.getAttribute('data-pid')); });
    var parent = getFloorParent();

    for (var i = 0; i < fresh.length; i++) {
      if (state.stop) break;
      var f = fresh[i];
      var pid = f.getAttribute('data-pid');
      var no = floorNo(f);
      var t0 = Date.now();

      if (settings.expandLzl && floorWanted(no, spec)) {
        // 抓取阶段只收数据，不写最终 DOM；头像也留给收尾统一补。
        var r = await ensureLzl(doc, f, live || !!iframe);
        r.pn = opts.pn;
        recordLzlModel(f, r);
        state.stats.msLzl += Date.now() - t0;
        state.stats.lzlClaim += r.claim;
        state.stats.lzlGot += r.got;
      }

      if (!live) {
        fixLazyImages(f);
        if (parent) {
          var node;
          try { node = document.adoptNode(f); } catch (e) { node = document.importNode(f, true); }
          parent.appendChild(node);
        }
      }
      state.seen.add(pid);
      state.stats.floors++;
      var pct = 30 + Math.min(45, (state.stats.floors / 400) * 45);
      setProgress(pct);
      setStatus('已收 ' + state.stats.floors + ' 楼 · 楼中楼 ' +
        state.stats.lzlGot + '/' + state.stats.lzlClaim + ' · 第 ' + (opts.pn || 1) + ' 页');
    }

    if (iframe) { try { iframe.remove(); } catch (e) { /* 忽略 */ } }
  }

  /** 遇到百度安全验证：停止整趟，让用户刷新页面手动通过验证后重跑。 */
  function stopForSecurity(pn, e) {
    state.stop = true;
    state.stats.pagesFailed.push(pn);
    log('第 ' + pn + ' 页遇到百度安全验证：' + (e && e.message ? e.message : '需要人工验证') +
      '。已停止，请刷新页面手动通过验证后重跑。', 'error');
    setStatus('遇到百度安全验证，已停止；请刷新页面手动验证后重跑');
  }

  async function startArchive() {
    if (state.busy) return;
    var issues = checkStructure();
    if (issues.length && !allFloors().length) {
      log('结构自检失败：' + issues.join('；'), 'error');
      setStatus('结构自检失败，见日志');
      return;
    }

    state.busy = true;
    state.stop = false;
    // 第二次点「开始整理」不能继承上一趟的接口缓存、失败计数和 observer；
    // 旧 observer 还盯着上一趟渲染出来的节点，会把新一趟的写入当成“贴吧晚到 ajax”。
    if (state.lzlObserver) {
      try { state.lzlObserver.disconnect(); } catch (e) { /* 忽略 */ }
      state.lzlObserver = null;
    }
    resetLzlApiState();
    avatarCache = new Map();
    avatarFail = new Map();
    avatarDead = 0;
    avatarStopLogged = false;
    state.lzlModel = new Map();
    state.obsSuppress = 0;
    state.lzlRepairLog = 0;
    state.seen = new Set();
    state.stats = newStats();
    state.curPn = getCurPn();
    ui.run.disabled = true;
    ui.stop.disabled = false;
    hideBanner();
    state.logs = [];
    renderLogs();
    setProgress(3);

    var tid = getTid();
    var total = Math.min(getTotalPages(), Math.max(1, num(settings.maxPages)));
    var spec = parseFloorSpec(settings.floorRange);
    var stopAt = specMaxFloor(spec);   // 0 = 表达式不封顶，翻到底
    var tAll = Date.now();
    var prefetch = null;

    log('开始：tid=' + tid + '，共 ' + total + ' 页（当前 pn=' + state.curPn + '）');
    if (getReplyNumText()) log('页面标注：' + getReplyNumText());
    if (settings.floorRange) {
      log('楼层筛选：' + settings.floorRange + (settings.keepFirst ? '（保留 1 楼）' : ''));
    }
    if (spec.bad.length) log('楼层表达式里看不懂的部分：' + spec.bad.join(' '), 'warn');

    try {
      for (var pn = 1; pn <= total; pn++) {
        if (state.stop) { log('已停止', 'warn'); break; }

        var tPage = Date.now();
        var msLzl0 = state.stats.msLzl;
        var msLoad = 0;
        setStatus('正在加载第 ' + pn + '/' + total + ' 页…');

        if (pn === state.curPn) {
          // 当前页是活的，处理它的楼中楼期间顺便把下一页 HTML 取回来。
          if (pn + 1 <= total && pn + 1 !== state.curPn) prefetch = prefetchPageDoc(pn + 1);
          await processDoc(document, { live: true, pn: pn, spec: spec });
        } else {
          // fetch 优先：老版帖子页是服务端渲染，直接拿 HTML 比等 iframe 里的贴吧 JS 快一个数量级。
          // 只有 fetch 被风控/验证页/0 层时才退回 iframe。
          var page = null;
          if (prefetch && prefetch.pn === pn) {
            var pf = prefetch;
            prefetch = null;
            var pd = await pf.promise;
            if (!pd && pf.error && pf.error.security) { stopForSecurity(pn, pf.error); break; }
            if (pd) page = { doc: pd, iframe: null, pn: pn, via: 'fetch', ms: pf.ms, prefetched: true };
          }
          if (!page) {
            try {
              page = await loadPageFast(pn);
            } catch (ePage) {
              if (ePage && ePage.security) { stopForSecurity(pn, ePage); break; }
              throw ePage;
            }
          }
          if (!page) {
            state.stats.pagesFailed.push(pn);
            log('第 ' + pn + ' 页彻底失败，已记入诊断；继续抓后面的页', 'error');
            continue;
          }
          msLoad = page.ms || 0;
          if (page.via === 'fetch') state.stats.pagesFetch.push(pn);
          else state.stats.pagesIframe.push(pn);
          // 处理这一页的楼中楼时，提前取下一页；只预取 fetch，不预取 live/iframe。
          if (pn + 1 <= total && pn + 1 !== state.curPn) prefetch = prefetchPageDoc(pn + 1);
          await processDoc(page.doc, { live: false, pn: pn, iframe: page.iframe, spec: spec });
        }
        state.stats.pagesLoaded++;

        log('第 ' + pn + ' 页耗时：加载 ' + fmtSec(msLoad) + ' · 楼中楼 ' +
          fmtSec(state.stats.msLzl - msLzl0) + ' · 合计 ' + fmtSec(Date.now() - tPage));

        if (stopAt && maxFloorNo() >= stopAt) {
          log('已经到第 ' + stopAt + ' 楼（筛选上限），停止翻页', 'ok');
          break;
        }
        if (pn !== state.curPn && pn < total && !state.stop) {
          await sleep(num(settings.pageDelay));
        }
      }

      // 抓取阶段所有 await 都结束了，现在才写最终 DOM。
      // 先给有缺口的层一次接口重试（只读请求，不碰 DOM），再一次性渲染。
      // 即使中途点了停止，也要把已经收下的 model 写回去，不能让已抓到的内容留在内存里。
      if (!state.stop) {
        setStatus('正在复核楼中楼缺口…');
        await retryIncompleteLzl();
      }
      setStatus('正在写回楼中楼…');
      // 这一段是我们自己在重写整块 DOM（写回 → 排序 → 补头像 → 收尾），observer 全程不参与；
      // 结束后统一冻结 + 按 model 复核一次，把这段窗口里贴吧可能做的重渲染一并抹平。
      state.lzlPipeline = true;
      try {
        renderLzlModel();

        sortFloors();
        applyRange(spec);
        state.stats.floors = allFloors().length;
        scrubLoginInfo(document);
        scrubHotTopic(document);
        normalizeThreadTitle(document);
        unfixTitleBar(document);
        fixLazyImages(document);

        // 头像只补一遍：先裁掉不要的楼层，别为马上要删的 183 层白探一遍。
        var tAv = Date.now();
        var avFixed = await restoreAvatars(document);
        state.stats.msAvatar += Date.now() - tAv;
        if (avFixed) log('头像：补回 ' + avFixed + ' 个');

        unlockCollapsedImages(document);
        if (settings.cleanNoise) cleanupNoise();
        cleanPager();
        stripLzlLoading(document);
        finalizeLzl(document);
        watchLzlControls();
        // 固化：摘掉贴吧的 j_lzl_* 钩子、lzl_hidden_* id 和容器 data-field，再换节点，
        // 让它晚到的 ajax 既找不到目标、也写不进我们这块（v1.0.2.1）。
        var frozen = freezeAllLzl();
        if (frozen) log('楼中楼：' + frozen + ' 层已固化（摘掉贴吧的渲染钩子）');
      } finally {
        state.lzlPipeline = false;
      }
      verifyLzlDom('写回后复核');

      var fp = getFloorParent();
      if (fp && fp.style) fp.style.paddingBottom = '0';

      setProgress(92);
      var title = getThreadTitle();
      if (title) document.title = title;

      setProgress(100);
      var stopped = state.stop;
      var failNote = state.stats.pagesFailed.length
        ? '，有 ' + state.stats.pagesFailed.length + ' 页加载失败（见诊断）'
        : '';
      var summary = state.stats.pagesLoaded + ' 页' + failNote + ' · ' + state.stats.floors + ' 楼 · 楼中楼 ' +
        state.stats.lzlGot + '/' + state.stats.lzlClaim + (stopped ? '（已停止）' : '');
      var missNote = state.stats.lzlMissing.length
        ? '，有 ' + state.stats.lzlMissing.length + ' 层楼中楼没补齐（见诊断）'
        : '';
      // 接口没走到定论的层：条数看着够，但页面首屏可能本来就短，不能当没事。
      var suspectFloors = [];
      state.lzlModel.forEach(function (m) {
        if (m.apiSuspect && m.status !== 'complete') suspectFloors.push(m.no);
      });
      var suspectNote = suspectFloors.length
        ? '，有 ' + suspectFloors.length + ' 层楼中楼接口没走通（条数可能不全，见诊断）'
        : '';
      var bad = stopped || state.stats.lzlMissing.length > 0 ||
        state.stats.pagesFailed.length > 0 || suspectFloors.length > 0;
      setStatus('完成：' + summary);
      log('完成：' + summary + missNote + suspectNote, bad ? 'warn' : 'ok');
      if (lzlApiTrace.length) {
        var trace = lzlApiTrace.slice(0, 40).join('，');
        if (lzlApiTrace.length > 40) trace += '…等 ' + lzlApiTrace.length + ' 层';
        log('接口明细：' + trace);
      }
      if (lzlApiStats.floors || lzlApiStats.fail) {
        log('楼中楼走接口：' + lzlApiStats.floors + ' 层' +
          (lzlApiStats.fail ? '，接口失败 ' + lzlApiStats.fail + ' 次' : '') +
          '；其余楼层走页面首屏/点击兜底', lzlApiStats.fail ? 'warn' : 'ok');
      }
      if (suspectFloors.length) {
        log('接口未走通：' + suspectFloors.length + ' 层（第 ' +
          suspectFloors.slice(0, 10).join('、') + (suspectFloors.length > 10 ? ' …' : '') +
          ' 楼）——这几层按页面当时给的条数收的，可能偏少；重跑一次通常能补上', 'warn');
      }
      log('总耗时 ' + fmtSec(Date.now() - tAll) + '（楼中楼 ' + fmtSec(state.stats.msLzl) +
        ' · 头像 ' + fmtSec(state.stats.msAvatar) + '）', 'ok');

      var bannerTitle = stopped ? '⏹ 已停止 — 当前已抓内容可以保存'
        : bad ? '⚠️ 有缺口 — 可以先保存，但请先看诊断'
        : '✅ 可以保存了';
      showBanner('<div>' + bannerTitle + ' — ' + esc(summary) + '</div>' +
        '<div class="mini">现在点浏览器里的 SingleFile 保存（文件名已设为帖子标题）</div>' +
        '<div class="mini">（保存成功后按 F5 刷新页面即可恢复正常浏览）</div>');

      if (settings.hideUiOnSave && !bad) {
        setTimeout(function () { hideOwnUI(); }, 2500);
      } else if (bad) {
        log('有页面或楼层没补齐，面板先不自动隐藏；保存前请看一眼上面的诊断', 'warn');
      }

    } catch (e) {
      log('出错：' + (e && e.message ? e.message : e), 'error');
      setStatus('出错，见日志');
      console.error(e);
    } finally {
      state.busy = false;
      ui.run.disabled = false;
      ui.stop.disabled = true;
    }
  }

  // ---------------------------------------------------------------- 后处理

  /**
   * 按楼层号重排。
   * 注意：只重排「楼层自己的位置」，绝不搬动别的节点——
   * 之前的写法把所有非楼层节点 appendChild 到最后，结果广告全被堆到页面末尾。
   */
  function sortFloors() {
    var parent = getFloorParent();
    if (!parent) return;
    var kids = Array.prototype.slice.call(parent.children);
    var isFloor = function (n) { return n.nodeType === 1 && n.hasAttribute && n.hasAttribute('data-pid'); };
    var floors = kids.filter(isFloor);
    if (floors.length < 2) return;
    var sorted = floors.slice().sort(function (a, b) { return floorNo(a) - floorNo(b); });
    var anchor = document.createComment('ta-sort');
    parent.insertBefore(anchor, floors[0]);
    var frag = document.createDocumentFragment();
    sorted.forEach(function (n) { frag.appendChild(n); });
    parent.insertBefore(frag, anchor);
    anchor.remove();
  }

  /** 按楼层表达式删楼层（spec 不传就现解析） */
  function applyRange(spec) {
    spec = spec || parseFloorSpec(settings.floorRange);
    if (!spec.has) return;
    var parent = getFloorParent();
    if (!parent) return;
    var removed = 0, kept = 0, unknown = 0;
    Array.prototype.slice.call(parent.children).forEach(function (n) {
      if (!(n.nodeType === 1 && n.hasAttribute && n.hasAttribute('data-pid'))) return;
      var no = floorNo(n);
      if (settings.keepFirst && no === 1) { kept++; return; }
      if (!no) { unknown++; kept++; return; }   // 读不到楼层号就别删，免得一刀切删光
      if (floorInSpec(no, spec)) { kept++; } else { n.remove(); removed++; }
    });
    state.stats.rangeRemoved = removed;
    log('楼层筛选：保留 ' + kept + ' 楼，删除 ' + removed + ' 楼' +
      (unknown ? '（' + unknown + ' 层读不到楼层号，已保留）' : ''));
  }

  /** 元素里既没字也没东西（图/输入/分隔线）就算空壳 */
  function isEmptyish(el) {
    if (!el || el.nodeType !== 1) return false;
    if ((el.textContent || '').trim()) return false;
    if (el.querySelector('img,iframe,video,canvas,br,hr,embed,object')) return false;
    // 表单控件：隐藏的当它不存在，可见的输入框/按钮说明这行还有东西
    var fields = el.querySelectorAll('input,select,textarea,button');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var t = (f.getAttribute('type') || '').toLowerCase();
      if (f.hasAttribute('hidden') || t === 'hidden') continue;
      if (t === '') {
        // 没写 type 的：input 默认是 text，select/textarea 也算有东西
        t = f.tagName === 'INPUT' ? 'text' : f.tagName.toLowerCase();
      }
      if (t === 'button' || t === 'submit' || t === 'text' || t === 'search' ||
          t === 'select' || t === 'textarea') return false;
      if ((f.value || '').trim()) return false;
    }
    return true;
  }

  /**
   * 整个子树里既没有字也没有图/控件 —— 只剩边框、背景色的“空白带”就是这种。
   * 背景图（inline style 里的 url()）不算空，免得删掉装饰性横幅。
   *
   * v0.2.6 补两条：贴吧 logo（a.search_logo）和关注按钮（a#j_head_focus_btn）
   * 在 DOM 里就是两个空 <a>，图案全靠样式表里的 background-image 画出来，
   * 老规则把它们当空壳删掉了。所以①只对“框”类标签做判断；②删之前看一眼计算样式。
   */
  var BLANK_TAGS = /^(DIV|SECTION|ASIDE|ARTICLE|UL|OL|LI|DL|DT|DD|P|TABLE|TBODY|THEAD|TFOOT|TR|TD|TH|H1|H2|H3|H4|H5|H6)$/;

  /** 靠样式表画出来的图形/文字（背景图、伪元素 content）也算“有东西” */
  function hasDrawnContent(el) {
    if (!el || el.nodeType !== 1) return false;
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || null;
    if (!win || !win.getComputedStyle) return false;
    try {
      var cs = win.getComputedStyle(el);
      if (cs && cs.backgroundImage && cs.backgroundImage !== 'none') return true;
      var pseudo = ['::before', '::after'];
      for (var i = 0; i < pseudo.length; i++) {
        var pc = win.getComputedStyle(el, pseudo[i]);
        if (!pc) continue;
        var c = pc.content;
        if (c && c !== 'none' && c !== 'normal' && c !== '""' && c !== "''") return true;
      }
    } catch (e) { /* 跨文档/老浏览器拿不到计算样式，就当它没东西 */ }
    return false;
  }

  function isBlankShell(el, depth) {
    if (!el || el.nodeType !== 1) return true;
    if (depth > 8) return false;
    // 绝不能碰这些：删了 <link>/<style> 页面样式就全没了（这是 v0.2.3 出过的重大事故）
    if (/^(LINK|STYLE|SCRIPT|META|BASE|TITLE|HEAD|HTML|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) return false;
    if ((el.textContent || '').trim()) return false;
    if (/^(IMG|IFRAME|VIDEO|CANVAS|INPUT|SELECT|TEXTAREA|BUTTON|OBJECT|EMBED|SVG|PICTURE|AUDIO|SOURCE)$/.test(el.tagName)) return false;
    // 只收拾“框”，行内标签一律放过（v0.2.6：贴吧 logo / 关注按钮就是空 <a> + CSS 背景图）
    if (!BLANK_TAGS.test(el.tagName)) return false;
    var st = (el.getAttribute && el.getAttribute('style')) || '';
    if (/url\(/i.test(st)) return false;
    for (var i = 0; i < el.children.length; i++) {
      if (!isBlankShell(el.children[i], depth + 1)) return false;
    }
    // 最后一道：样式表里画的背景图/伪元素文字，DOM 里看不见但用户看得到
    if (hasDrawnContent(el)) return false;
    return true;
  }

  /**
   * 把删完页码条 / 回复数之后剩下的空白壳一并收掉（只动楼层外面）。
   * 从后往前删：子节点先被收掉，父节点自然也就变空了。
   * 只在 <body> 里扫，且跳过 svg —— 这两点都是血的教训。
   */
  /** 自己的面板是 shadow DOM：host 的 light DOM 是空的，绝不能被“空白壳”清理误删 */
  function isOwnUI(el) {
    if (!el) return false;
    if (el.id === HOST_ID) return true;
    var host = document.getElementById(HOST_ID);
    return !!(host && el.contains && el.contains(host));
  }

  function collapseBlankShells(root) {
    var scope = root || document;
    var body = scope.body || document.body;
    var keep = getFloorParent();
    var ownHost = document.getElementById(HOST_ID);
    var removed = 0;
    var all = $$('*', body);
    for (var i = all.length - 1; i >= 0; i--) {
      var n = all[i];
      if (!n.parentElement) continue;
      if (n === body) continue;
      if (n === keep) continue;
      if (n.id === 'j_p_postlist') continue;
      if (n === ownHost || (ownHost && n.contains && n.contains(ownHost))) continue;
      if (n.closest && n.closest(S.floor)) continue;    // 楼层里的东西一律不动
      if (n.closest && n.closest('svg')) continue;      // svg 内部结构别动
      if (!isBlankShell(n, 0)) continue;
      n.remove();
      removed++;
    }
    return removed;
  }

  /** 逐级往上删掉因此变空的容器（最多 up 层），避免留下一条空白带 */
  function pruneEmpty(el, up) {
    var n = el, removed = 0;
    up = up == null ? 3 : up;
    // 注意：允许删到 body 的直接子节点（空壳就该删），但永远不碰 body 自己
    while (n && up-- > 0 && n.parentElement && n !== document.body) {
      if (isOwnUI(n)) break;                             // 别顺着父链把面板带走
      if (!isEmptyish(n)) break;
      // 同 isBlankShell：只删“框”，且样式表里画了东西的（背景图/伪元素文字）不删
      if (!BLANK_TAGS.test(n.tagName)) break;
      if (hasDrawnContent(n)) break;
      var p = n.parentElement;
      n.remove();
      removed++;
      n = p;
    }
    return removed;
  }

  /**
   * 把「共 N 页」改成「共1页」，但保留回复数的颜色 span。
   * 贴吧实际结构是 `99回复贴，共<span class="red">2</span>页`，
   * 数字在子节点里，所以不能拿 innerHTML 直接跑正则（v0.2.3 就没改成功）。
   */
  function fixPageCount() {
    var changed = 0;
    $$('li.l_reply_num, .l_reply_num, li, span, em, b, i, font, a').forEach(function (n) {
      if (!n.parentElement) return;
      if (n.closest && n.closest(S.floor)) return;      // 楼层里的正文不动
      var t = n.textContent || '';
      var m = /共\s*(\d+)\s*页/.exec(t);
      if (!m) return;
      if (!n.children.length) {
        n.textContent = t.replace(/共\s*\d+\s*页/g, '共1页');
        changed++;
        return;
      }
      // 「99回复贴，共<span class="red">2</span>页」：数字在子节点里，
      // 取最后一个文字等于该数字的子元素来改，避免把回复数误改成 1
      var num = m[1], kid = null;
      for (var i = 0; i < n.children.length; i++) {
        var c = n.children[i];
        if (!c.children.length && (c.textContent || '').trim() === num) kid = c;
      }
      if (kid) {
        kid.textContent = '1';
        changed++;
        return;
      }
      // 结构认不出来时，宁可丢颜色 span 也不能留「共2页」
      var f = t.replace(/共\s*\d+\s*页/g, '共1页');
      if (f !== t) { n.textContent = f; changed++; }
    });
    return changed;
  }

  /**
   * 静态存档里翻页没意义：删掉页码条 / 跳页框，把「57回复贴，共2页」改成「共1页」
   * （这条信息贴吧单页帖子也会显示，属于正常版式，不能整条删）；
   * 删完再把只剩边框的空壳收掉，否则会剩一条空白带。
   */
  function cleanPager() {
    var removed = 0;
    var changed = 0;
    var parents = [];
    var pagers = $$('li.l_pager, .pb_list_pager, .l_pager, #j_p_postlist_pager, .pager_jump, .jump_page, #jumpPage, .core_pager, .pager input, .pb_list_pager input');
    pagers.forEach(function (n) {
      if (n.parentElement && parents.indexOf(n.parentElement) < 0) parents.push(n.parentElement);
      n.remove();
      removed++;
    });
    // 页码条旁边可能还留着“跳到 [] 页 确定”“尾页”之类的散件
    parents.forEach(function (p) {
      Array.prototype.slice.call(p.children).forEach(function (n) {
        if (n.hasAttribute && n.hasAttribute('data-pid')) return;
        // 「57回复贴，共2页」这条是贴吧正常的信息条，必须留着，不能当散件删掉
        if (n.hasAttribute && /(^|\s)l_reply_num(\s|$)/.test(n.getAttribute('class') || '')) return;
        if (/回复贴/.test(n.textContent || '')) return;
        var t = (n.textContent || '').replace(/\s+/g, '');
        if (!t || /^\d+$/.test(t) || /^共\d+页$/.test(t) || /跳到|确定|尾页|上一页|下一页/.test(t)) {
          n.remove();
          removed++;
        }
      });
      // 跳页框（input/button）即使没类名也要清掉
      Array.prototype.slice.call(p.querySelectorAll('input,button,select,textarea,label')).forEach(function (n) {
        n.remove();
        removed++;
      });
    });
    // 回复数那条要保留（贴吧单页帖子也会显示「0回复贴，共1页」，属于正常版式），
    // 只把「共 N 页」改成 1 —— 现在所有楼层都在同一个文档里了。
    changed += fixPageCount();

    // 跳页框被删掉后常剩下「, 跳到 页」这样的散字
    $$('li, div, span, p, a, label, em, b').forEach(function (n) {
      if (!n.parentElement || n.children.length) return;
      if (n.closest && n.closest(S.floor)) return;
      var t = (n.textContent || '').replace(/\s+/g, '');
      if (!t) return;
      if (/^[,，、]?跳到页?$/.test(t) || /^[,，、]?确定$/.test(t)) {
        var p = n.parentElement;
        n.remove();
        removed++;
        if (p) removed += pruneEmpty(p);
      }
    });
    // 删完可能剩下一根空的边框条，一路往上清
    parents.forEach(function (p) {
      if (p && p.isConnected) removed += pruneEmpty(p);
    });
    // 最后收一遍：页码条那一条带边框的“空白带”往往还留着一层壳
    // 万一这里出错也只能吞掉：绝不能因为它把整个整理流程中断
    try {
      removed += collapseBlankShells(document);
    } catch (e) {
      log('收空白壳时出错（已跳过）：' + (e && e.message), 'warn');
    }
    if (removed || changed) {
      log('清理翻页条 ' + removed + ' 个节点' + (changed ? '，回复数改为共1页' : ''));
    }
  }

  // 去掉登录态的个人信息：顶部账号条和右侧“我的贴吧”面板里有用户名、
  // 个人主页 ID、消息入口。它们不是帖子内容；楼层里的作者名/头像一律不动。
  function scrubLoginInfo(root) {
    var n = 0;
    $$('#com_userbar,.com_userbar,#my_tieba_mod', root || document).forEach(function (el) {
      if (el && el.parentNode) {
        el.parentNode.removeChild(el);
        n++;
      }
    });
    if (n) log('清理：已移除登录态个人信息 ' + n + ' 处（楼层作者名保留）');
  }

  // 右侧“贴吧热议榜”是推荐内容，不是帖子；连同它那个只负责撑高度的空壳一起删。
  function scrubHotTopic(root) {
    var n = 0;
    $$('.topic_list_box', root || document).forEach(function (box) {
      var parent = box.parentElement;
      box.remove();
      n++;
      if (parent && !parent.children.length && !(parent.textContent || '').trim()) parent.remove();
    });
    if (n) log('清理：已移除贴吧热议榜');
  }

  function cleanupNoise() {
    var removed = 0;

    // 底部那条「N 回复贴，共1页 / 返回××吧」是原帖页面的收尾，留着比凭空撑空白更像原版；
    // 但 .pb_footer 里的其它东西（编辑器、空链接、页脚）连同这个盒子本身都别留。
    // 所以先把这一条从 pb_footer 里挑出来，剩下的交给下面的选择器清掉。
    $$('.pb_footer').forEach(function (box) {
      Array.prototype.slice.call(box.children).forEach(function (n) {
        var cls = n.nodeType === 1 ? (n.getAttribute('class') || '') : '';
        if (/(^|\s)p_thread(\s|$)/.test(cls)) return;
        n.remove();
        removed++;
      });
      box.style.paddingBottom = '0';
    });

    var sel = NOISE_SELECTORS.join(',');
    $$(sel).forEach(function (n) { n.remove(); removed++; });

    // 楼层列表里除了楼层本身什么都不留：广告位、占位符、分隔条都在这里
    var parent = getFloorParent();
    if (parent) {
      Array.prototype.slice.call(parent.children).forEach(function (n) {
        if (n.nodeType === 1 && n.hasAttribute && n.hasAttribute('data-pid')) return;
        n.remove();
        removed++;
      });
    }

    // 楼层之外：class / id 里带独立单词 ad 的容器也清掉（不碰楼层内部正文）
    var adWord = /(^|[\s_-])(ad|ads|advert|advertise|advertisement)([\s_-]|$)/i;
    $$('div,aside,section').forEach(function (n) {
      if (n.closest && n.closest(S.floor)) return;   // 楼层正文里的东西一律不动
      var cls = typeof n.className === 'string' ? n.className : '';
      if (adWord.test(cls) || adWord.test(n.id || '')) { n.remove(); removed++; }
    });

    $$('iframe').forEach(function (f) {
      if (f.getAttribute('aria-hidden') === 'true') { f.remove(); removed++; }
    });
    state.stats.noiseRemoved = removed;
    log('清理噪音节点 ' + removed + ' 个');
  }

  // ---------------------------------------------------------------- 诊断

  function showDiag() {
    var floors = allFloors();
    var claims = 0, got = 0, pending = [], apiBad = [], suspect = [];
    if (state.lzlModel.size) {
      // 有 model 时以 model 为准：DOM 里可能还躺着旧的首屏条目或贴吧刚插回来的控件。
      state.lzlModel.forEach(function (m) {
        var c = m.total != null ? m.total : Math.max(m.claim || 0, m.items.length);
        var g = m.wrote != null ? m.wrote : m.items.length;
        claims += c;
        got += g;
        if (m.apiStatus === 'blocked' || m.apiStatus === 'error') {
          apiBad.push('第 ' + m.no + ' 楼[' + m.apiStatus + ']');
        }
        if (m.apiSuspect && m.status !== 'complete') {
          suspect.push('第 ' + m.no + ' 楼 ' + g + '/' + c +
            (m.apiStatus ? ' [' + m.apiStatus + ']' : ' [未请求]'));
        }
        if (g < c) {
          pending.push('第 ' + m.no + ' 楼 ' + g + '/' + c +
            (m.apiStatus ? ' [' + m.apiStatus + ']' : ''));
        }
      });
    } else {
      floors.forEach(function (f) {
        var n = f.querySelectorAll(S.lzlItem).length;
        var c = lzlClaim(f, n);
        if (!c) return;
        claims += c;
        got += n;
        if (n < c) pending.push('第 ' + floorNo(f) + ' 楼 ' + n + '/' + c);
      });
    }

    var pageLine = '页面：成功 ' + state.stats.pagesLoaded + ' 页' +
      '（fetch ' + state.stats.pagesFetch.length + '，iframe ' + state.stats.pagesIframe.length + '）' +
      (state.stats.pagesFailed.length ? '，失败 ' + state.stats.pagesFailed.join('/') : '，无失败');
    var apiLine = '接口：涉及 ' + lzlApiStats.floors + ' 层' +
      (lzlApiStats.fail ? '，失败 ' + lzlApiStats.fail + ' 次' : '') +
      (lzlApiSkip ? '，后续跳过 ' + lzlApiSkip + ' 层' : '');
    var lines = [
      '版本：v' + VERSION,
      'URL：' + location.href,
      'tid：' + getTid() + '　吧名：' + (getForumName() || '(未取到)') + '　fid：' + (getForumId() || '(未取到)'),
      '标题：' + (getThreadTitle() || '(未取到)'),
      '楼层容器命中：' + $$(S.list).length + '　楼层数：' + floors.length + '　最大楼层号：' + maxFloorNo(),
      '分页：' + getTotalPages() + ' 页　' + (getReplyNumText() || ''),
      '楼层筛选：' + (settings.floorRange || '不限') + '　当前楼层数：' + floors.length,
      pageLine,
      '楼中楼：' + got + '/' + claims + (pending.length ? '　未补齐 ' + pending.length + ' 层' : '　全部补齐'),
      pending.length ? '未补齐：' + pending.slice(0, 12).join('，') + (pending.length > 12 ? ' …' : '') : '',
      apiLine,
      apiBad.length ? '接口失败层：' + apiBad.slice(0, 20).join('，') +
        (apiBad.length > 20 ? ' …共 ' + apiBad.length + ' 层' : '') : '',
      suspect.length ? '接口未走通层（条数可能不全）：' + suspect.slice(0, 20).join('，') +
        (suspect.length > 20 ? ' …共 ' + suspect.length + ' 层' : '') : '',
      lzlApiTrace.length ? '接口明细：' + lzlApiTrace.slice(0, 12).join('，') +
        (lzlApiTrace.length > 12 ? ' …共 ' + lzlApiTrace.length + ' 层' : '') : '',
      '楼中楼输入框残留：' + $$('.lzl_editor_container,.j_lzl_editor_container').length +
        '　广告节点：' + $$('.j_click_ad,.pb-ad,.post-ad').length
    ].filter(Boolean);

    lines.forEach(function (l) { log(l); });
    setStatus('诊断已输出到日志与 Console');
    console.log('%c[贴吧归档] 诊断', 'font-weight:bold');
    lines.forEach(function (l) { console.log(l); });
    if (pending.length) console.log('[贴吧归档] 未补齐楼层：', pending);
    if (state.stats.pagesFailed.length) console.log('[贴吧归档] 失败页：', state.stats.pagesFailed);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------------------------------------------------------------- 启动

  /**
   * 另一个贴吧脚本已经挂了自己的面板（最常见是旧版「贴吧整帖助手」）：
   * 两边都用 #tieba-archive-host 当锚点，谁先注入谁建 UI，后注入的那个
   * 会在 mountUI 里静默 return——表现就是「明明装了新版，面板还是旧版本号」。
   *
   * 判断不能只看 data-ta-ui：旧版是同一份代码改出来的，也带这个属性，
   * 所以还得对版本号——面板右上角那串就是它自己写的。
   */
  function isOwnHost(host) {
    if (!host) return false;
    if (host.getAttribute('data-ta-version') === VERSION) return true;
    var sr = host.shadowRoot;
    var ver = sr && sr.querySelector ? sr.querySelector('.hd .ver') : null;
    return !!(ver && String(ver.textContent || '').trim() === 'v' + VERSION);
  }

  function detectForeignHost() {
    var host = document.getElementById(HOST_ID);
    if (!host || isOwnHost(host)) return false;
    try {
      console.warn('[贴吧归档] 检测到另一个贴吧脚本已挂载面板（可能是旧版「贴吧整帖助手」），' +
        '本脚本 v' + VERSION + ' 不接管 UI。到篡改猴里停用旧脚本后刷新即可。');
    } catch (e) { /* 控制台不可用也不影响 */ }
    showDuplicateHint();
    return true;
  }

  /**
   * 反过来的时序：我们先挂好了面板，旧脚本随后才注入。
   * 事件驱动，盯 body 新增节点，出现第二个同 id 的 host 就提示一次。
   */
  function watchDuplicateHost(ownHost) {
    if (!window.MutationObserver) return;
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n.nodeType === 1 && n.id === HOST_ID && n !== ownHost) {
            mo.disconnect();
            try {
              console.warn('[贴吧归档] 又有一个贴吧脚本挂了同 id 的面板，可能装了旧版，建议到篡改猴里停用它。');
            } catch (e) { /* 忽略 */ }
            showDuplicateHint('late');
            return;
          }
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: false });
  }

  /**
   * @param {string} [mode] 'skipped'（面板被别人占了，我们没接管）/ 'late'（我们挂了，旧脚本随后又挂了一个）
   */
  function showDuplicateHint(mode) {
    if (document.getElementById('ta-dup-hint')) return;
    var box = document.createElement('div');
    box.id = 'ta-dup-hint';
    box.style.cssText = 'position:fixed;z-index:2147483647;left:16px;top:96px;max-width:360px;' +
      'background:#fff8e6;color:#664d03;border:1px solid #ffe08a;border-radius:10px;' +
      'padding:10px 12px;font:12.5px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif;' +
      'box-shadow:0 8px 24px rgba(0,0,0,.14);';
    box.innerHTML = '<b>检测到另一个贴吧脚本（v' + esc(VERSION) + '）</b><br>' +
      (mode === 'late'
        ? '本脚本已经挂了面板，但页面上又冒出一个同名的旧脚本面板。两套同时跑容易互相覆盖，'
        : '本脚本没有接管面板：页面上已经有一个别的贴吧脚本（多半是旧版「贴吧整帖助手」）先挂了。') +
      '请到篡改猴里停用旧脚本，再刷新本页。' +
      '<div><button style="margin-top:6px;cursor:pointer">知道了</button></div>';
    box.querySelector('button').addEventListener('click', function () { box.remove(); });
    (document.body || document.documentElement).appendChild(box);
  }

  function init(tries) {
    tries = tries || 0;
    if (detectForeignHost()) return;   // 面板被别的脚本占了，别再抢
    var floors = allFloors();
    // 页面偶尔会比 document-idle 更晚一点才渲染出楼层，给几次机会再放弃
    if (!floors.length && tries < 12) {
      setTimeout(function () { init(tries + 1); }, 400);
      return;
    }
    if (!$('#j_p_postlist') && !floors.length) return; // 不是帖子主体页（比如列表页），不注入
    guardTitleBar();
    mountUI();
    log('已加载 v' + VERSION + '（面板自动隐藏：' + (settings.hideUiOnSave ? '开' : '关') + '）：' + getThreadTitle());
    var totalPages = getTotalPages();
    if (totalPages > 1) log('这个帖子共 ' + totalPages + ' 页');
    var issues = checkStructure();
    issues.forEach(function (s) { log('注意：' + s, 'warn'); });
    if (!issues.length) setStatus('就绪。共 ' + totalPages + ' 页 / 本页 ' + allFloors().length + ' 楼。');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(init, 300); });
  } else {
    setTimeout(init, 300);
  }
})();
