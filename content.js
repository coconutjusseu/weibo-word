/* ============================================================
   Weibo → Word Camouflage  /  content.js  v4
   架构改了：不再"给微博加壳 + 遮遮掩掩"，
   而是把正文抽出来、用我们自己的 DOM 重画一份 Word 文档。
   微博原页面整体隐去（保留布局，无限加载照常），
   所以登录页、侧栏、页脚、视频播放器外壳、logo 全都没有出现的机会。
   ============================================================ */
(function () {
  "use strict";
  if (window.__wbwLoaded) return;
  window.__wbwLoaded = true;

  const DOC_TITLE = "2027年度工作计划";
  const state = {
    on: true,
    count: 0,
    figs: 0,
    words: 0,
    origTitle: document.title,
    doc: null,
    flow: null,
    cards: [],
    page: "",
    more: null,
    feed: "",
    feedAt: 0,
    /* 切组瞬间：源页面把旧分组的卡片留在 DOM 里不换，
       下一轮采集会立刻把它们重新排进纸面，看起来就是“又跳回上一个分组”。
       这里记下切换前的卡片节点 + 文本快照，5 秒内凡是内容一字未变的旧节点一律不收，
       等微博真的把新分组吐出来。 */
    swapAt: 0,
    prevCards: null,
    /* 未经分组过滤的原始候选，切组判定只认这份 */
    rawList: [],
    /* 被安全校验拦下的误点次数（防止点到“关注”按钮），popup 里能看到 */
    blocked: 0,
    scrollers: 0,
    srcCards: 0,
    pending: 0,
    /* 本轮被判定为「同一内容重复出现」而跳过的条数，popup 里能看到 */
    dups: 0,
    /* 本轮被剔除的条数（侧栏推荐位 / 未关注的人 / 广告） */
    skipped: 0,
    /* 每一轮"清空重画"就 +1。卡片上的排版标记只认当前 epoch：
       微博切分组时常常复用同一批 DOM 节点，如果标记是永久的，
       再切回来就会以为"这篇已经排过了"，纸面一片空白。 */
    epoch: 1
  };

  /* 内容指纹 → 同一前缀下的若干 section。
     微博经常把同一条微博挂两份 DOM（推荐流的“二次曝光”、
     虚拟列表的复用缓冲），逐节点排版就会在纸面上出现两遍。
     这里按「作者 + 正文前 60 字」分桶，再逐条比正文：
     正文相同、或一条是另一条的前缀（截断 vs 全文），才算同一条。 */
  const secBuckets = new Map();

  function bucketOf(key) {
    let arr = secBuckets.get(key);
    if (!arr) {
      arr = [];
      secBuckets.set(key, arr);
    }
    return arr;
  }

  /* 两条正文是不是同一篇：全等，或者互为前缀（折叠/展开） */
  function samePost(a, b) {
    if (!a || !b) return a === b;
    if (a === b) return true;
    const short = a.length < b.length ? a : b;
    const long = a.length < b.length ? b : a;
    return short.length >= 12 && long.indexOf(short) === 0;
  }

  /* 微博首页的四个分组。key 要短，用于 data-feed。
     标签文字里不能带“微博”二字（那等于自己把品牌露出来），
     所以“最新微博”在菜单栏上写“最新”。 */
  const FEEDS = [
    { key: "follow", label: "关注", re: /^(关注|关注流)$/ },
    { key: "recommend", label: "推荐", re: /^(推荐|推荐流|发现)$/ },
    { key: "latest", label: "最新", re: /^(最新微博|最新|实时微博|实时)$/ },
    { key: "friend", label: "好友圈", re: /^(好友圈|好友)$/ }
  ];

  /* ---------------- 选择器 ---------------- */
  const S = {
    card: [
      "article",
      '[class*="Feed_wrap"]',
      '[action-type="feed_list_item"]',
      '[class*="feed_list_item"]',
      '[class*="card-wrap"]'
    ],
    author: ['[class*="head-info_name"]', '[class*="head_name"]', '[class*="NickName"]', "a[nick-name]"],
    time: ['[class*="head-info_time"]', '[class*="head_time"]', "time"],
    /* 长微博的全文节点排在前面：微博折叠正文时，完整文本通常
       另有一个 hidden 节点（feed_list_content_full / *_full / contentFull），
       它的 textContent 是完整的，不用点“展开全文”就能拿到。 */
    text: [
      '[node-type="feed_list_content_full"]',
      '[class*="detail_wbtext_full"]',
      '[class*="wbtext_full"]',
      '[class*="contentFull"]',
      '[class*="detail_wbtext"]',
      '[node-type="feed_list_content"]',
      '[class*="wbtext"]',
      '[class*="detail_text"]',
      ".WB_text"
    ],
    toolbar: ['[class*="Feed_control"]', '[class*="toolbar_item"]', '[class*="card-act"]', "footer"]
  };

  const q = (root, list) => {
    for (const sel of list) {
      try {
        const el = root.querySelector(sel);
        if (el) return el;
      } catch (e) {}
    }
    return null;
  };

  /* ---------------- 图标 ---------------- */
  const svg = (inner, size, stroke) =>
    '<svg width="' + (size || 16) + '" height="' + (size || 16) + '" viewBox="0 0 20 20" fill="none" stroke="' +
    (stroke || "#3b3b3b") + '" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round">' + inner + "</svg>";

  const I = {
    save: svg('<path d="M3.5 3.5h10.2L16.5 6v10.5h-13z"/><path d="M6.5 3.5h6v4h-6z"/><rect x="6.5" y="11" width="7" height="5.5"/>', 15),
    undo: svg('<path d="M6.5 7.5h7a4 4 0 0 1 0 8H9"/><path d="M9 4.5l-3 3 3 3"/>', 15),
    redo: svg('<path d="M13.5 7.5h-7a4 4 0 0 0 0 8H11"/><path d="M11 4.5l3 3-3 3"/>', 15),
    paste: svg(
      '<path d="M7 4.2H4.9c-.5 0-.9.4-.9.9v11c0 .5.4.9.9.9h10.2c.5 0 .9-.4.9-.9v-11c0-.5-.4-.9-.9-.9H13"/>' +
        '<rect x="7" y="2.2" width="6" height="3.6" rx="1"/><path d="M7.2 9.4h5.6M7.2 12.2h5.6M7.2 15h3.4"/>',
      19
    ),
    cut: svg(
      '<circle cx="5.4" cy="14.4" r="1.9"/><circle cx="14.6" cy="14.4" r="1.9"/><path d="M6.8 12.9L14.6 3.2M13.2 12.9L5.4 3.2"/>',
      15
    ),
    copy: svg(
      '<rect x="6.4" y="3.4" width="9.2" height="11.4" rx="1"/><path d="M4.4 6.4H3.6c-.4 0-.8.4-.8.8v9c0 .4.4.8.8.8h8.6c.4 0 .8-.4.8-.8v-1"/>',
      15
    ),
    brush: svg(
      '<path d="M3.4 3.6h5.2v3.6H3.4z"/><path d="M8.6 5.4h2.8c.4 0 .7.3.7.7v2.2h-3.5"/><path d="M9.4 8.3h3.2v4.1c0 1-.8 1.8-1.8 1.8h-1.3"/>',
      15
    ),
    growFont: svg('<path d="M2.4 15.4l4.2-10.8 4.2 10.8M4 12h5.2"/><path d="M14.6 6.2v7M12.2 8.6l2.4-2.4 2.4 2.4"/>', 15),
    shrinkFont: svg('<path d="M2.4 15.4l4.2-10.8 4.2 10.8M4 12h5.2"/><path d="M12.2 7.4l2.4 2.4 2.4-2.4"/>', 15),
    clearFmt: svg(
      '<path d="M3 4.6h7.2M6.6 4.6l-1.4 8.2M3.2 12.8h4.6"/><path d="M12.2 10.4l4.2 4.2M16.4 10.4l-4.2 4.2"/>',
      15
    ),
    highlight: svg(
      '<path d="M4.6 11.8l5.2-5.2 3.2 3.2-5.2 5.2H4.6z"/><path d="M3 16.6h6.4"/><path d="M9.8 4.2a1.6 1.6 0 0 1 2.3 0l1.9 1.9a1.6 1.6 0 0 1 0 2.3"/>',
      15
    ),
    fontColor: svg('<path d="M2.6 12.4L6.4 3.4l3.8 9M3.9 9.4h5"/><path d="M10.6 15.6h6.2"/>', 15),
    changeCase: svg('<path d="M2 12.6L4.8 6l2.8 6.6M2.9 10.6h3.8"/><path d="M9.4 12.6l2.6-5.8 2.6 5.8M10.2 10.8h3.6"/><path d="M9.4 4.4h3.2l-3.2 4h3.4"/>', 15),
    multiList: svg(
      '<path d="M9 5h8M9 10h8M9 15h8"/><circle cx="3.2" cy="5" r=".9" fill="#3b3b3b" stroke="none"/><circle cx="4.6" cy="10" r=".9" fill="#3b3b3b" stroke="none"/><circle cx="3.2" cy="15" r=".9" fill="#3b3b3b" stroke="none"/>',
      15
    ),
    sort: svg('<path d="M3 5h8M3 9h6M3 13h4"/><path d="M14.4 4v12M12 13.4l2.4 2.6 2.4-2.6"/>', 15),
    mark: svg('<path d="M13.2 3v13.2"/><path d="M10.8 3h4.8"/><path d="M6 6.4c1.6 0 2.6 1 2.6 2.4S7.6 11.2 6 11.2"/><path d="M6 11.2h3.4M6 11.2v2.6"/>', 15),
    shading: svg('<path d="M6.4 3.8h7.2l3 8.6H3.4z"/><path d="M7.6 12.4v3.8M12.4 12.4v3.8"/><path d="M3 17.4h2.6M8.7 17.4h2.6M14.4 17.4H17"/>', 15),
    border: svg('<rect x="3" y="3" width="14" height="14" rx=".6"/><path d="M3 10h14M10 3v14"/>', 15),
    select: svg('<path d="M3 3h2.6M8.7 3h2.6M14.4 3H17v2.6M17 8.7v2.6M17 14.4V17h-2.6M11.4 17H8.7M5.6 17H3v-2.6M3 11.4V8.7M3 5.6V3"/><path d="M10.5 9.6l4.2 4.2"/><path d="M14.4 8.4l.4 5.2-5.2-.4"/>', 15),
    dictation: svg('<rect x="7.2" y="2.8" width="5.6" height="8.4" rx="2.8"/><path d="M4.6 9.6a5.4 5.4 0 0 0 10.8 0M10 15v2.4M7.4 17.4h5.2"/>', 16),
    editor: svg('<path d="M4 16.4h3.2L16 7.6l-3.2-3.2-8.8 8.8z"/><path d="M11.6 5.6l3.2 3.2"/>', 16),
    alignL: svg('<path d="M3 5h14M3 8.3h9M3 11.6h14M3 14.9h9"/>'),
    alignC: svg('<path d="M3 5h14M5.5 8.3h9M3 11.6h14M5.5 14.9h9"/>'),
    alignR: svg('<path d="M3 5h14M8 8.3h9M3 11.6h14M8 14.9h9"/>'),
    alignJ: svg('<path d="M3 5h14M3 8.3h14M3 11.6h14M3 14.9h14"/>'),
    bullets: svg(
      '<circle cx="4" cy="5.6" r=".95" fill="#3b3b3b" stroke="none"/><circle cx="4" cy="10.2" r=".95" fill="#3b3b3b" stroke="none"/><circle cx="4" cy="14.8" r=".95" fill="#3b3b3b" stroke="none"/><path d="M7 5.6h10M7 10.2h10M7 14.8h10"/>'
    ),
    number: svg(
      '<path d="M7 5.6h10M7 10.2h10M7 14.8h10"/><path d="M3.1 4.2l.9-.6v3.4M2.9 9.1c.2-.5.7-.7 1.1-.5.4.2.5.7.2 1l-1.3 1.6h1.5M2.9 13.4h1.6M2.9 13.4c.9 0 1.4.4 1.3 1-.1.6-.7.9-1.5.6"/>'
    ),
    indentMore: svg('<path d="M3 5h14M3 15h14M7 10h10M3 7.6l2.4 2.4L3 12.4"/>'),
    indentLess: svg('<path d="M3 5h14M3 15h14M7 10h10M5.4 7.6L3 10l2.4 2.4"/>'),
    spacing: svg('<path d="M3 5h14M3 15h14M10 7.2v5.6M7.6 10.1h4.8M10 7.2l-1.4 1.4M10 7.2l1.4 1.4M10 12.8l-1.4-1.4M10 12.8l1.4 1.4"/>'),
    find: svg('<circle cx="9" cy="9" r="5"/><path d="M12.8 12.8L17 17"/>'),
    replace: svg('<path d="M3 4.6h7M3 7.8h5"/><path d="M13.6 4.4h2.9v5.2"/><path d="M15 12.2l1.5-2.6 1.5 2.6"/><path d="M3 12.4h7M3 15.6h5"/>'),
    newdoc: svg('<path d="M5.2 2.6h6.4l3.2 3.2v11.6H5.2z"/><path d="M11.4 2.8v3.2h3.1"/><path d="M9.9 9.6v4.4M7.7 11.8h4.4"/>'),
    person: svg('<circle cx="10" cy="7.2" r="3.1"/><path d="M4.6 16.6c0-2.9 2.4-4.7 5.4-4.7s5.4 1.8 5.4 4.7"/>', 14),
    min: svg('<path d="M1.5 5h7"/>', 11),
    max: svg('<rect x="1.5" y="1.5" width="7" height="7"/>', 11),
    close: svg('<path d="M1.5 1.5l7 7M8.5 1.5l-7 7"/>', 11)
  };

  /* ---------------- 外壳 ---------------- */
  function el(tag, cls, html) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }
  const btn = (icon, extra) => '<div class="wbw-btn ' + (extra || "") + '">' + icon + "</div>";
  const txt = (t, extra) => '<div class="wbw-btn txt ' + (extra || "") + '">' + t + "</div>";

  const SHELL_HTML =
    '<div class="wbw-titlebar">' +
    '<div class="wbw-qat">' +
    '<div class="wbw-qi">' + I.save + "</div>" +
    '<div class="wbw-qi">' + I.undo + "</div>" +
    '<div class="wbw-qi">' + I.redo + "</div>" +
    "</div>" +
    '<div class="wbw-title"><span class="wbw-wicon">W</span>' + DOC_TITLE + " - Word</div>" +
    '<div class="wbw-account">' +
    '<span class="wbw-share">共享</span>' +
    '<span class="wbw-login" data-act="login">登录</span>' +
    '<span class="wbw-avatar">' + I.person + "</span>" +
    "</div>" +
    '<div class="wbw-winbtns">' +
    '<div class="wbw-wb">' + I.min + "</div>" +
    '<div class="wbw-wb">' + I.max + "</div>" +
    '<div class="wbw-wb close">' + I.close + "</div>" +
    "</div>" +
    "</div>" +
    '<div class="wbw-tabs">' +
    '<div class="wbw-tab file">文件</div>' +
    '<div class="wbw-tab on">开始</div>' +
    '<div class="wbw-tab">插入</div>' +
    '<div class="wbw-tab">绘图</div>' +
    '<div class="wbw-tab">设计</div>' +
    '<div class="wbw-tab">布局</div>' +
    '<div class="wbw-tab">引用</div>' +
    '<div class="wbw-tab">邮件</div>' +
    '<div class="wbw-tab">审阅</div>' +
    '<div class="wbw-tab">视图</div>' +
    '<div class="wbw-tab">帮助</div>' +
    '<span class="wbw-tabsep"></span>' +
    '<div class="wbw-feedtab" data-feed="follow">关注</div>' +
    '<div class="wbw-feedtab" data-feed="recommend">推荐</div>' +
    '<div class="wbw-feedtab" data-feed="latest">最新</div>' +
    '<div class="wbw-feedtab" data-feed="friend">好友圈</div>' +
    '<div class="wbw-tabs-right">' +
    '<span class="wbw-autosave"><span class="wbw-switch"></span>自动保存</span>' +
    '<span class="wbw-searchwrap">' + I.find + '<input id="wbw-search" type="text" placeholder="搜索（Alt + Q）" spellcheck="false" autocomplete="off"></span>' +
    "</div>" +
    "</div>" +
    '<div class="wbw-tools">' +
    /* 剪贴板：一个大的粘贴按钮 + 剪切 / 复制 / 格式刷 三小竖排 */
    '<div class="wbw-group wbw-g-clip"><div class="wbw-row">' +
    '<div class="wbw-bigbtn">' + I.paste + '<span class="biglabel">粘贴</span><span class="caret">▼</span></div>' +
    '<div class="wbw-col">' + btn(I.cut, "sm") + btn(I.copy, "sm") + btn(I.brush, "sm") + "</div>" +
    '</div><div class="wbw-glabel">剪贴板</div></div>' +
    /* 字体 */
    '<div class="wbw-group wbw-g-font">' +
    '<div class="wbw-row"><div class="wbw-fontbox" style="width:138px">等线（中文正文）<span class="caret">▼</span></div>' +
    '<div class="wbw-fontbox" style="width:46px">11<span class="caret">▼</span></div>' +
    btn(I.growFont) + btn(I.shrinkFont) + btn(I.clearFmt) + "</div>" +
    '<div class="wbw-row">' + txt("B", "b") + txt("I", "i") + txt("U", "u") +
    '<div class="wbw-btn txt strike">ab</div>' +
    '<div class="wbw-btn txt sub">x<sub>2</sub></div>' +
    '<div class="wbw-btn txt sup">x<sup>2</sup></div>' +
    '<span class="wbw-vline"></span>' + btn(I.highlight) + btn(I.fontColor) + btn(I.changeCase) + "</div>" +
    '<div class="wbw-glabel">字体</div></div>' +
    /* 段落 */
    '<div class="wbw-group wbw-g-para">' +
    '<div class="wbw-row">' + btn(I.bullets) + btn(I.number) + btn(I.multiList) +
    '<span class="wbw-vline"></span>' + btn(I.indentLess) + btn(I.indentMore) +
    '<span class="wbw-vline"></span>' + btn(I.sort) + btn(I.mark) + "</div>" +
    '<div class="wbw-row">' + btn(I.alignL) + btn(I.alignC) + btn(I.alignR) + btn(I.alignJ) +
    '<span class="wbw-vline"></span>' + btn(I.spacing) + btn(I.shading) + btn(I.border) + "</div>" +
    '<div class="wbw-glabel">段落</div></div>' +
    /* 样式：样式库按列铺开并随窗口伸缩，右端不会空出一条灰带 */
    '<div class="wbw-group wbw-g-style">' +
    '<div class="wbw-row"><div class="wbw-fontbox" style="width:100px">正文<span class="caret">▼</span></div>' +
    '<div class="wbw-btn txt" style="font-size:11px">更改样式<span class="caret">▼</span></div></div>' +
    '<div class="wbw-styles">' +
    '<div class="wbw-style">正文</div><div class="wbw-style s2">标题 1</div>' +
    '<div class="wbw-style s3">标题 2</div><div class="wbw-style s4">标题 3</div>' +
    '<div class="wbw-style s5">标题</div><div class="wbw-style s6">副标题</div>' +
    '<div class="wbw-style s7">强调</div><div class="wbw-style s8">要点</div>' +
    '<div class="wbw-style s9">引用</div><div class="wbw-style">无间隔</div>' +
    '<div class="wbw-style s11">图注</div><div class="wbw-style s12">题注</div>' +
    '<div class="wbw-style s13">引文</div><div class="wbw-style s14">列表段落</div>' +
    '<div class="wbw-style s15">标题 4</div>' +
    '</div><div class="wbw-glabel">样式</div></div>' +
    /* 编辑 */
    '<div class="wbw-group wbw-g-edit"><div class="wbw-row">' + btn(I.find) + btn(I.replace) + btn(I.select) +
    '<div class="wbw-btn txt wbw-newdoc" data-act="post">' + I.newdoc + "新建</div></div>" +
    '<div class="wbw-glabel">编辑</div></div>' +
    /* 语音 */
    '<div class="wbw-group wbw-g-voice"><div class="wbw-row">' + btn(I.dictation, "tall") + "</div>" +
    '<div class="wbw-glabel">语音</div></div>' +
    /* 编辑器：Word 365 右端入口，贴在右边缘 */
    '<div class="wbw-group wbw-g-editor"><div class="wbw-row">' +
    '<div class="wbw-btn txt wbw-editorbtn">' + I.editor + "编辑器</div></div>" +
    '<div class="wbw-glabel">编辑器</div></div>' +
    "</div>";

  const BOSS_HTML =
    '<div class="boss-paper">' +
    '<div class="boss-head"><span>XX 有限公司</span><span>内部资料</span></div>' +
    '<div class="boss-title">2027 年度工作计划</div>' +
    '<div class="boss-sub">综合管理部 · 2026 年 12 月</div>' +
    '<p class="noindent">一、总体思路</p>' +
    "<p>2027 年，部门围绕公司年度经营目标和精细化管理要求，以制度执行、成本管控、协同效率为主线，重点推进流程线上化、预算滚动管理和供应商分级三项工作，确保各项管理指标稳中有升。</p>" +
    "<p>年度目标：制度执行到位率不低于 95%，单据平均流转时长压缩至 2.5 天以内，部门预算执行偏差控制在 5% 以内，集中采购覆盖率提升至 85%。</p>" +
    '<p class="noindent">二、重点任务</p>' +
    "<p>（一）流程线上化。上半年完成剩余 3 类单据的线上流转改造，同步梳理审批节点 20 个以上，明确各节点时限与责任岗位，减少线下补签环节。</p>" +
    "<p>（二）预算滚动管理。建立月度滚动预测与偏差预警机制，每月 10 日前出具上月执行分析，对偏差超过 5% 的科目逐项说明原因并提出纠偏措施。</p>" +
    "<p>（三）供应商分级管理。按履约质量、交付周期、价格水平三个维度建立分级台账，年内完成全部在册供应商的分级评定，淘汰不合格供应商不少于 5 家。</p>" +
    '<p class="noindent">三、保障措施</p>' +
    "<p>一是明确责任分工，每项任务落实到岗到人，纳入季度考核；二是加强跨部门沟通，每季度组织一次经营分析会，形成问题清单并跟踪闭环；三是完善台账管理，做到数据可追溯、口径可核对。</p>" +
    '<p class="noindent">四、时间安排</p>' +
    "<p>一季度完成方案制定与制度修订；二季度推进线上化改造并试运行；三季度开展中期评估，调整偏差；四季度完成全年总结与次年预算衔接。</p>" +
    "</div>";

  /* 没有识别到内容时（登录页、搜索页、改版后）显示的兜底文档 */
  const EMPTY_HTML =
    '<div class="wbw-notehead">' +
    "<span>XX 有限公司</span><span>综合管理部</span>" +
    "</div>" +
    '<div class="wbw-notetitle">关于做好 2027 年度预算编制工作的通知</div>' +
    '<p class="wbw-p">各部门、各项目部：</p>' +
    '<p class="wbw-p">为做好 2027 年度预算编制工作，现将有关事项通知如下，请各部门按时间节点报送。</p>' +
    '<p class="wbw-p">一、编制口径。收入按合同履约进度确认，成本按项目归集，费用按部门归口。跨年度项目需分年度列示，并在备注中说明依据。</p>' +
    '<p class="wbw-p">二、报送时间。各部门于 12 月 15 日前完成初稿，12 月 20 日前完成内部复核，12 月 25 日前提交财务部汇总。</p>' +
    '<p class="wbw-p">三、有关要求。数据须与业务台账一致，重大增减事项单独说明原因；新增支出项目应附测算依据及审批意见。</p>' +
    '<p class="wbw-p">联系人：财务部 综合预算岗　电话：内线 8021</p>' +
    '<div class="wbw-notefoot">综合管理部<br>2026 年 12 月 9 日</div>';

  const WORD_ICON =
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
        '<rect width="32" height="32" rx="3" fill="#2b579a"/>' +
        '<path d="M8 9h3l2 9 2-9h3l2 9 2-9h3l-3.4 14h-3L16 15l-2.6 8h-3z" fill="#fff"/></svg>'
    );

  function buildShell() {
    if (document.getElementById("wbw-shell")) return;

    const shell = el("div", null, SHELL_HTML);
    shell.id = "wbw-shell";

    const bar = el("div");
    bar.id = "wbw-statusbar";
    bar.innerHTML =
      "<span>第 1 页，共 1 页</span>" +
      '<span id="wbw-words">字数 0</span>' +
      "<span>中文（中国）</span>" +
      '<span class="wbw-spacer"></span>' +
      '<span class="wbw-views"><i></i><i class="fill"></i><i></i></span>' +
      '<span class="wbw-zoom"><span>−</span><span class="wbw-track"><span class="wbw-knob"></span></span><span>+</span></span>' +
      '<span class="wbw-pct">100%</span>';

    const lb = el("div");
    lb.id = "wbw-lightbox";
    lb.addEventListener("click", closeLightbox);

    const boss = el("div", null, BOSS_HTML);
    boss.id = "wbw-boss";

    document.body.appendChild(shell);
    document.body.appendChild(bar);
    document.body.appendChild(lb);
    document.body.appendChild(boss);
    wireShell();
    syncAccount();
  }

  /* ---------------- 标题栏里的"登录""共享""新建"和搜索框 ----------------
     这些都是 Word 本身有的位置和样式，点了照旧走源页面的功能，
     所以未登录时也能在工具栏里登录，不用切回微博原貌。 */
  function findSourceInput() {
    const roots = srcRoots();
    for (let i = 0; i < roots.length; i++) {
      const inp = roots[i].querySelector(
        'input[type="search"],input[placeholder*="搜"],input[placeholder*="搜索"]'
      );
      if (inp) return inp;
    }
    return null;
  }

  function setInputValue(inp, v) {
    try {
      const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (desc && desc.set) desc.set.call(inp, v);
      else inp.value = v;
    } catch (e) {
      inp.value = v;
    }
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  }

  let accountAt = 0;
  function syncAccount() {
    const box = document.querySelector("#wbw-shell .wbw-login");
    if (!box) return;
    /* 已经认出来了就别每轮再翻一遍源页面 */
    if (box.dataset.act === "account" && Date.now() - accountAt < 8000) return;
    accountAt = Date.now();
    const nickEl = q(document.body, S.author);
    const nick = nickEl ? (nickEl.getAttribute("nick-name") || nickEl.textContent || "").trim() : "";
    if (nick && nick.length <= 12 && !/微博|登录|注册/.test(nick)) {
      box.textContent = nick;
      box.setAttribute("data-act", "account");
    } else {
      box.textContent = "登录";
      box.setAttribute("data-act", "login");
    }
  }

  function wireShell() {
    const shell = document.getElementById("wbw-shell");
    if (!shell || shell.dataset.wired === "1") return;
    shell.dataset.wired = "1";

    shell.addEventListener("click", (ev) => {
      const ft = ev.target && ev.target.closest ? ev.target.closest(".wbw-feedtab") : null;
      if (ft) {
        ev.preventDefault();
        switchFeed(ft.getAttribute("data-feed"));
        return;
      }
      const hit = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
      if (!hit) return;
      const act = hit.getAttribute("data-act");
      if (act === "login") {
        const n = findSourceAction(/^(登录|立即登录|去登录|登录\/注册)$/);
        if (n) {
          try {
            n.click();
          } catch (e) {}
        }
      } else if (act === "post") {
        const n = findSourceAction(/^(发微博|发头条|写微博|新建微博|发布)$/);
        if (n) {
          try {
            n.click();
          } catch (e) {}
        }
      }
    });

    const si = document.getElementById("wbw-search");
    if (si) {
      si.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        ev.preventDefault();
        ev.stopPropagation();
        const v = (si.value || "").trim();
        if (!v) return;
        const inp = findSourceInput();
        if (!inp) return;
        setInputValue(inp, v);
        inp.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
        );
        inp.blur();
        si.blur();
      });
      /* Word 的 Alt+Q 聚焦搜索框 */
      si.addEventListener("blur", () => {
        si.value = "";
      });
    }
  }

  /* ============================================================
     1. 原页面整体隐去：visibility 而不是 display:none
        —— 保留布局高度，微博的滚动加载才不会被我们弄死
     ============================================================ */
  function concealSource() {
    Array.prototype.forEach.call(document.body.children, (n) => {
      if (!n) return;
      const tag = n.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "NOSCRIPT") return;
      if (n.id && n.id.indexOf("wbw-") === 0) return;
      if (n === state.doc) return;
      if (n.getAttribute("data-wbw-src") === "1") return;
      n.setAttribute("data-wbw-src", "1");
    });
  }
  function restoreSource() {
    document.querySelectorAll("[data-wbw-src]").forEach((n) => n.removeAttribute("data-wbw-src"));
  }

  /* ============================================================
     2. 文档层：我们自己的 DOM，跟微博没有半点关系
     ============================================================ */
  function ensureDoc() {
    let doc = document.getElementById("wbw-doc");
    if (doc) {
      state.doc = doc;
      state.flow = doc.querySelector(".wbw-flow");
      return doc;
    }
    doc = el("div");
    doc.id = "wbw-doc";
    /* 固定层 + 自己滚动：不管微博把滚动锁在 body 还是内层容器，我们都能滚 */
    doc.className = "wbw-scroll";
    const paper = el("div", "wbw-paper");
    const flow = el("div", "wbw-flow");
    paper.appendChild(flow);
    doc.appendChild(paper);
    document.body.appendChild(doc);
    doc.addEventListener("scroll", nearBottom, { passive: true });
    ensureSpacer();
    state.doc = doc;
    state.flow = flow;
    return doc;
  }

  /* 页面本身留一段空高：不少加载逻辑挂在 window 的滚动事件上，
     哪怕看不见，也得让 window 有得滚，才发得出那个信号 */
  function ensureSpacer() {
    if (document.getElementById("wbw-spacer")) return;
    const sp = el("div");
    sp.id = "wbw-spacer";
    sp.style.cssText = "height:3200px;width:1px;pointer-events:none;visibility:hidden;";
    document.body.appendChild(sp);
  }

  /* ---------------- 媒体地址 ---------------- */
  function srcsetFirst(s) {
    if (!s) return "";
    const first = String(s).split(",")[0].trim();
    return first.split(/\s+/)[0] || "";
  }
  function pick() {
    for (let i = 0; i < arguments.length; i++) {
      const v = arguments[i];
      if (v && typeof v === "string" && v.trim() && v.trim() !== "about:blank") return v.trim();
    }
    return "";
  }
  function extractMedia(node) {
    const video = node.tagName === "VIDEO";
    const pic = node.closest("picture");
    const picSource = pic ? pic.querySelector("source[srcset]") : null;
    const srcEl = node.querySelector ? node.querySelector("source[src]") : null;
    const poster = video ? pick(node.poster, node.getAttribute("data-poster"), node.getAttribute("poster")) : "";
    const src = pick(
      node.currentSrc,
      node.getAttribute("data-src"),
      node.getAttribute("data-original"),
      node.getAttribute("src"),
      srcsetFirst(node.getAttribute("srcset")),
      srcsetFirst(node.getAttribute("data-srcset")),
      srcEl ? srcEl.getAttribute("src") : "",
      picSource ? srcsetFirst(picSource.getAttribute("srcset")) : ""
    );
    return { node: node, video: video, src: src, poster: poster };
  }
  function isMediaNode(node) {
    if (node.tagName === "VIDEO") return true;
    if (node.closest('[class*="Avatar"],[class*="avatar"],[class*="avator"]')) return false;
    if (node.closest('a[href*="/media"],figure,[role="figure"],picture,[class*="picture"],[class*="Picture"],[class*="video"],[class*="Video"]'))
      return true;
    if (
      node.getAttribute("data-src") ||
      node.getAttribute("data-original") ||
      node.getAttribute("srcset") ||
      node.getAttribute("data-srcset")
    )
      return true;
    const w = parseInt(node.getAttribute("width"), 10) || node.naturalWidth || node.clientWidth || 0;
    const h = parseInt(node.getAttribute("height"), 10) || node.naturalHeight || node.clientHeight || 0;
    return Math.max(w, h) >= 112;
  }
  function extOf(url, video) {
    const m = /\.(jpe?g|png|gif|webp|mp4|mov|m3u8)(?:[?#]|$)/i.exec(url || "");
    if (m) return m[1].toLowerCase();
    return video ? "mp4" : "jpg";
  }

  /* ---------------- 附件预览 ---------------- */
  function openLightbox(src, isVideo, name) {
    const lb = document.getElementById("wbw-lightbox");
    if (!lb || !src) return;
    lb.innerHTML = "";
    lb.appendChild(el("span", "wbw-lb-name", name || ""));
    lb.appendChild(el("span", "wbw-lb-close", "✕"));
    let node;
    if (isVideo) {
      node = document.createElement("video");
      node.src = src;
      node.controls = true;
      node.autoplay = true;
      node.muted = true;
    } else {
      node = document.createElement("img");
      node.src = src;
      node.setAttribute("referrerpolicy", "no-referrer");
    }
    lb.appendChild(node);
    node.addEventListener("error", () => {
      if (!lb.querySelector(".wbw-lb-err")) {
        lb.appendChild(el("div", "wbw-lb-err", "该附件无法在当前页预览（源地址需要登录或已失效）"));
      }
    });
    node.addEventListener("click", (ev) => ev.stopPropagation());
    lb.classList.add("on");
  }
  function closeLightbox() {
    const lb = document.getElementById("wbw-lightbox");
    if (!lb) return;
    lb.classList.remove("on");
    lb.innerHTML = "";
  }

  /* ============================================================
     3. 把一条微博变成文档里的一段
     ============================================================ */
  function cleanClone(src) {
    const box = src.cloneNode(true);
    box
      .querySelectorAll("[data-wbw-owned],.wbw-hide,.wbw-head,.wbw-figs,.wbw-meta,.wbw-emo,script,style,noscript")
      .forEach((n) => n.remove());

    /* 表情图 → 文字；其它图一律不带 */
    box.querySelectorAll("img").forEach((img) => {
      const alt = (img.getAttribute("alt") || "").trim();
      const cls = typeof img.className === "string" ? img.className : "";
      const emo = /emoticon|emoji/i.test(cls) || (alt.charAt(0) === "[" && alt.length <= 12);
      if (emo && alt) img.parentNode.replaceChild(document.createTextNode(" " + alt + " "), img);
      else img.remove();
    });

    box.querySelectorAll("video,source,canvas,svg,iframe,button,audio").forEach((n) => n.remove());

    /* 站内的"展开/收起"这类操作字 */
    box.querySelectorAll("a,span,div,em,i,b").forEach((n) => {
      if (n.children.length) return;
      const t = (n.textContent || "").trim();
      if (t === "展开" || t === "收起" || t === "全文" || t === "查看全文" || t === "展开全文") n.remove();
    });

    const frag = document.createDocumentFragment();
    while (box.firstChild) frag.appendChild(box.firstChild);
    return frag;
  }

  function buildFigs(card) {
    const nodes = [];
    card.querySelectorAll("img,video").forEach((n) => {
      if (isMediaNode(n)) nodes.push(n);
    });
    if (!nodes.length) return null;

    const wrap = el("div", "wbw-figs");
    wrap.appendChild(document.createTextNode("附件："));
    const seen = {};
    let i = 0,
      v = 0;

    nodes.forEach((n) => {
      const info = extractMedia(n);
      const isVideo = info.video || /\.(mp4|mov|m3u8)(?:[?#]|$)/i.test(info.src);
      const playable = info.src;
      const display = isVideo ? info.poster || info.src : info.src;
      if (!playable && !display) return;
      const key = playable || display;
      if (seen[key]) return;
      seen[key] = 1;

      let name;
      if (isVideo) name = "MEDIA_" + String(++v).padStart(2, "0") + "." + extOf(playable || display, true);
      else name = "IMG_" + String(++i).padStart(2, "0") + "." + extOf(display, false);

      const a = el("a", "wbw-fig", name);
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (isVideo && playable) openLightbox(playable, true, name);
        else openLightbox(display, false, name);
      });
      wrap.appendChild(a);
      state.figs++;
    });

    return wrap.childNodes.length > 1 ? wrap : null;
  }

  function toolbarText(card) {
    const tb = q(card, S.toolbar);
    if (!tb) return "";
    let t = (tb.textContent || "").replace(/\s+/g, " ").trim();
    if (!t) return "";
    t = t.replace(/(转发|评论|赞|收藏|分享|阅读)/g, " · $1").replace(/^[\s·]+/, "");
    if (t.length > 60) t = t.slice(0, 60);
    return t;
  }

  /* 归一化：去掉空白与零宽字符，用来做去重指纹和长度比较。
     只比长度、不比原文，是为了“折叠 → 展开”后仍能认出是同一条。 */
  function normText(s) {
    return String(s == null ? "" : s)
      .replace(/[\u200b-\u200f\ufeff]/g, "")
      .replace(/\s+/g, "");
  }

  /* 正文节点：按选择器优先级取，同一优先级里取最长的那一个。
     长微博的完整文本往往在另一个 hidden 节点里，
     所以“全文”选择器排在最前，且优先挑长的。 */
  function textNodeOf(card) {
    for (let i = 0; i < S.text.length; i++) {
      let best = null;
      let bestLen = 0;
      try {
        card.querySelectorAll(S.text[i]).forEach((n) => {
          const len = normText(n.textContent).length;
          if (len > bestLen) {
            bestLen = len;
            best = n;
          }
        });
      } catch (e) {}
      if (best) return best;
    }
    return null;
  }

  /* ---------------- 长微博：展开全文 ---------------- */
  const EXPAND_RE = /^(展开全文|查看全文|显示全文|点击展开|点此展开|全文|展开)$/;

  function expandNodeOf(card) {
    let hit = null;
    try {
      const list = card.querySelectorAll('a,span,div,em,i,b,button,[role="button"]');
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.children.length > 1) continue;
        const t = normText(n.textContent);
        if (!EXPAND_RE.test(t)) continue;
        /* 光写“展开”的可能是“展开更多评论”，要 class/action-type 佐证 */
        if (t === "展开" || t === "全文") {
          const sig = String(n.className || "") + " " + String(n.getAttribute("action-type") || "");
          if (!/expand|full|more|fold/i.test(sig)) continue;
        }
        hit = n;
        break;
      }
    } catch (e) {}
    if (!hit) {
      try {
        hit = card.querySelector('[action-type*="expand"],[action-type*="feed_list_expand"]');
      } catch (e) {}
    }
    return hit;
  }

  /* 明确表示“正文被折叠”的字样。只有这类才值得替用户自动点一下；
     光写“全文”“展开”的可能是别的功能，留着入口让用户自己点。 */
  const HARD_EXPAND = /^(展开全文|查看全文|显示全文|点击展开|点此展开)$/;

  function looksTruncated(card) {
    const n = textNodeOf(card);
    const t = n ? String(n.textContent || "").replace(/\s+$/, "") : "";
    return /(…|\.\.\.|⋯)\s*$/.test(t);
  }

  /* 自动替用户点一次“展开全文”（源页面只是隐去，仍可点击）。
     点完微博会把正文补长，下一轮 render 通过长度差看出来并就地替换。 */
  function maybeExpand(card) {
    const node = expandNodeOf(card);
    if (!node) return false;
    /* 不是明确的“展开全文”，正文结尾也没有省略号：不自动点 */
    if (!HARD_EXPAND.test(normText(node.textContent)) && !looksTruncated(card)) return false;

    const el2 = textNodeOf(card);
    const len = normText(el2 ? el2.textContent : "").length;
    if (card.__wbwExpBase == null) card.__wbwExpBase = len;
    else if (len > card.__wbwExpBase + 20) card.__wbwExpOk = 1;
    if (card.__wbwExpOk) return false;

    const tries = card.__wbwExpN || 0;
    if (tries >= 3) return false;
    const now = Date.now();
    if (card.__wbwExpAt && now - card.__wbwExpAt < 900) return false;
    card.__wbwExpN = tries + 1;
    card.__wbwExpAt = now;
    try {
      node.click();
    } catch (e) {}
    return true;
  }

  /* 文档里的「展开全文」：自动点不掉时留给用户自己点 */
  function syncMore(sec, card) {
    const old = sec.querySelector(".wbw-more");
    const need = !card.__wbwExpOk && !!expandNodeOf(card);
    if (!need) {
      if (old) old.remove();
      return;
    }
    if (old) return;
    const link = el("a", "wbw-more", "［展开全文］");
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      card.__wbwExpN = 0;
      card.__wbwExpAt = 0;
      card.__wbwExpOk = 0;
      card.__wbwExpBase = null;
      const n = expandNodeOf(card);
      if (n) {
        try {
          n.click();
        } catch (e) {}
      }
      setTimeout(render, 300);
      setTimeout(render, 900);
    });
    const meta = sec.querySelector(".wbw-meta");
    if (meta) sec.insertBefore(link, meta);
    else sec.appendChild(link);
  }

  /* 用户 id：微博卡片上至少有三处来源
     - 作者链接的 usercard="id=1234567890"
     - 作者链接 href="/u/1234567890"（或 //weibo.com/u/1234567890）
     - 卡片头部容器上的 data-uid / uid
     昵称会改，数字 uid 不会，所以题注两个都留。 */
  const UID_RE = [
    /(?:^|[?&;,\s])id[=:]\s*(\d{4,})/i,
    /\/(?:u|profile)\/(\d{4,})/,
    /^\s*(\d{5,})\s*$/
  ];

  function uidFrom(v) {
    if (!v) return "";
    const s = String(v);
    for (let i = 0; i < UID_RE.length; i++) {
      const m = UID_RE[i].exec(s);
      if (m && m[1]) return m[1];
    }
    return "";
  }

  function uidOf(card, aEl) {
    const probes = [];
    const push = (n) => {
      if (!n || !n.getAttribute) return;
      probes.push(
        n.getAttribute("usercard"),
        n.getAttribute("data-uid"),
        n.getAttribute("uid"),
        n.getAttribute("data-user-id"),
        n.getAttribute("href")
      );
    };
    push(aEl);
    /* 作者往上三层：uid 常挂在头像卡 / head-info 那一层，
       而不是昵称那个 <a> 上 */
    if (aEl) {
      let p = aEl.parentElement,
        d = 0;
      while (p && p !== card && d < 3) {
        const u = uidFrom(
          p.getAttribute && (p.getAttribute("usercard") || p.getAttribute("data-uid") || p.getAttribute("uid"))
        );
        if (u) return u;
        try {
          const inner = p.querySelector && p.querySelector("a[href*='/u/'],a[usercard],a[href*='/profile/']");
          if (inner) {
            const v = uidFrom(inner.getAttribute("usercard") || inner.getAttribute("href"));
            if (v) return v;
          }
        } catch (e) {}
        p = p.parentElement;
        d++;
      }
    }
    for (let i = 0; i < probes.length; i++) {
      const u = uidFrom(probes[i]);
      if (u) return u;
    }
    return "";
  }

  /* 去重指纹：作者 + 正文前 60 字（分桶用）。
     展开全文只是在末尾追加，前 60 字不变，所以这个键在“折叠→展开”前后稳定；
     是否真的同一篇，还要同一桶里再比正文（见 samePost）。 */
  function fingerprint(card) {
    const aEl = q(card, S.author);
    const tEl = q(card, S.time);
    const bodyEl = textNodeOf(card);
    if (!aEl && !bodyEl) return null;

    let author = aEl ? (aEl.getAttribute("nick-name") || aEl.textContent || "").trim() : "";
    author = author.replace(/\s+/g, " ").slice(0, 24);

    let time = tEl ? (tEl.textContent || "").trim() : "";
    if (time) {
      time = time.split("来自")[0].replace(/[·|]/g, " ").replace(/\s+/g, " ").trim();
      if (time.length > 22) time = time.slice(0, 22);
    }

    const norm = normText(bodyEl ? bodyEl.textContent : "");
    const media = card.querySelector("img,video");
    if (!norm && !media) return null;

    let tail = norm.slice(0, 60);
    if (!tail) {
      const src = media
        ? media.currentSrc ||
          media.getAttribute("src") ||
          media.getAttribute("data-src") ||
          media.getAttribute("poster") ||
          "media"
        : "media";
      tail = "#" + src;
    }
    return {
      key: (author || "?") + "\u0001" + tail,
      author,
      uid: uidOf(card, aEl),
      time,
      norm,
      len: norm.length,
      bodyEl
    };
  }

  /* 就地更新：展开全文之后正文变长，只换正文和附件，卡片顺序不动 */
  function refreshSection(sec, card, fp) {
    const body = sec.querySelector(".wbw-body");
    if (!body) return false;
    const oldLen = sec.__wbwLen || 0;

    const frag = fp.bodyEl ? cleanClone(fp.bodyEl) : document.createDocumentFragment();
    body.innerHTML = "";
    while (frag.firstChild) body.appendChild(frag.firstChild);

    state.figs -= sec.__wbwFigs || 0;
    const oldFigs = sec.querySelector(".wbw-figs");
    if (oldFigs) oldFigs.remove();
    const before = state.figs;
    const figs = buildFigs(card);
    if (figs) sec.insertBefore(figs, body.nextSibling);
    sec.__wbwFigs = state.figs - before;

    const nowLen = normText(sec.textContent).length;
    state.words += nowLen - oldLen;
    sec.__wbwLen = nowLen;
    /* 正文长度单独记一份：判断"内容有没有变长"必须比正文，
       拿整段（含题注、注脚）去比，正文永远显得比它短，就永远不刷新 */
    sec.__wbwBodyLen = fp.len;
    sec.__wbwNorm = fp.norm;

    /* uid 有时比正文晚一轮才出现，补到题注里，不重排整条 */
    const head = sec.querySelector(".wbw-head");
    if (head && fp.uid && !head.querySelector(".wbw-uid")) {
      const u = el("span", "wbw-uid", "UID " + fp.uid);
      const at = head.querySelector(".wbw-at");
      if (at && at.nextSibling) head.insertBefore(u, at.nextSibling);
      else if (at) head.appendChild(u);
      else head.insertBefore(u, head.firstChild);
    }
    return true;
  }

  function buildSection(card, fp) {
    if (!fp.author && !fp.uid && !fp.bodyEl) return null;

    const sec = el("div", "wbw-sec");

    if (fp.author || fp.time || fp.uid) {
      const head = el("div", "wbw-head");
      /* 题注 @昵称；昵称抓不到时退回 uid，绝不写“@转载”糊过去 */
      head.appendChild(el("span", "wbw-at", "@" + (fp.author || fp.uid || "转载")));
      if (fp.uid) head.appendChild(el("span", "wbw-uid", "UID " + fp.uid));
      if (fp.time) head.appendChild(el("span", "wbw-time", fp.time));
      sec.appendChild(head);
    }

    const body = el("div", "wbw-body");
    if (fp.bodyEl) {
      const frag = cleanClone(fp.bodyEl);
      while (frag.firstChild) body.appendChild(frag.firstChild);
    }
    const hasText = (body.textContent || "").trim().length > 0;

    const before = state.figs;
    const figs = buildFigs(card);
    sec.__wbwFigs = state.figs - before;
    if (!hasText && !figs) return null; /* 骨架屏/还没渲染出内容，下一轮再试 */
    sec.appendChild(body);

    if (figs) sec.appendChild(figs);

    const meta = toolbarText(card);
    if (meta) sec.appendChild(el("div", "wbw-meta", meta));

    return sec;
  }

  /* ---------------- 兜底文档 ---------------- */
  function renderEmpty(flow) {
    const box = el("div", "wbw-empty", EMPTY_HTML);
    flow.appendChild(box);
    state.words = (box.textContent || "").replace(/\s/g, "").length;
  }

  /* ---------------- 收集条目 ---------------- */
  function isNestedCard(card) {
    let p = card.parentElement;
    while (p && p !== document.body) {
      for (const sel of S.card) {
        try {
          if (p.matches(sel)) return true;
        } catch (e) {}
      }
      p = p.parentElement;
    }
    return false;
  }

  /* 侧栏、推荐位、热榜：这些地方出现的同一套卡片结构不是当前分组的内容。
     旧实现是整页扫 article，所以右边栏、页脚推荐、浮层里的卡片
     全被当成信息流排进文档，纸面才会混进没关注的人和推荐位。 */
  const NOT_FEED_SEL = [
    "aside",
    '[role="complementary"]',
    '[class*="right-col"]',
    '[class*="right_col"]',
    '[class*="RightSide"]',
    '[class*="rightSide"]',
    '[class*="side-bar"]',
    '[class*="SideBar"]',
    '[class*="hot-list"]',
    '[class*="HotList"]',
    '[class*="recommend-list"]',
    '[class*="RecommendList"]'
  ];

  function inSideBox(n) {
    for (let i = 0; i < NOT_FEED_SEL.length; i++) {
      try {
        if (n.closest(NOT_FEED_SEL[i])) return true;
      } catch (e) {}
    }
    return false;
  }

  /* 源站自己 display:none 的容器 = SPA 缓存的另一个分组，不是当前内容。
     只认 display，不认 visibility —— 源页面整体是被我们用 visibility 隐去的，
     认 visibility 会把所有卡片都判成隐藏。 */
  function hiddenByDisplay(n) {
    let p = n,
      d = 0;
    while (p && p !== document.body && d < 10) {
      try {
        if (p.hidden) return true;
        const st = p.getAttribute && p.getAttribute("style");
        if (st && /display\s*:\s*none/i.test(st)) return true;
        const cs = window.getComputedStyle ? window.getComputedStyle(p) : null;
        if (cs && cs.display === "none") return true;
      } catch (e) {}
      p = p.parentElement;
      d++;
    }
    return false;
  }

  function isAdCard(card) {
    const cls = String(card.className || "");
    if (/promote|Promote|feed[-_]?ad([_-]|$)|AdCard/i.test(cls)) return true;
    try {
      if (card.getAttribute("data-ad") === "1" || card.getAttribute("is-ad") === "1") return true;
    } catch (e) {}
    return false;
  }

  /* 「关注」「好友圈」里，微博会插进“你可能感兴趣”的卡片：
     这种卡片头部挂一个「关注」按钮，而自己关注的人不会有。
     这是判别“这条我到底关没关注”唯一可靠的信号。
     只认「关注 / +关注 / 关注他」，不认「已关注 / 互相关注」。 */
  function followButtonIn(card) {
    let list;
    try {
      list = card.querySelectorAll('button,a,[role="button"],div[class*="Follow"]');
    } catch (e) {
      return null;
    }
    const max = Math.min(list.length, 16);
    for (let i = 0; i < max; i++) {
      const n = list[i];
      const t = (n.textContent || "").trim();
      if (!t || t.length > 4) continue;
      if (!/^[+＋]?\s*(关注|关注他|关注她|添加关注)$/.test(t)) continue;
      /* 正文、互动区里的“关注”二字不算，只认卡片头部那块 */
      try {
        if (n.closest('[class*="wbtext"],[class*="detail"],[class*="Feed_control"],[class*="toolbar"],[class*="WB_text"]'))
          continue;
      } catch (e) {}
      return n;
    }
    return null;
  }

  function collectCards() {
    let cards = [];
    for (const sel of S.card) {
      try {
        document.querySelectorAll(sel).forEach((n) => {
          if (cards.indexOf(n) < 0) cards.push(n);
        });
      } catch (e) {}
    }
    cards = cards.filter((c) => !isNestedCard(c));

    /* 原始候选留一份：切组判定要比“源页面这张卡还在不在”，
       而不是“排版后的纸面上还有没有”。按分组做的过滤（未关注的人）
       会让同一批节点在切组前后条数不同，用过滤后的集合比会误判成“换组了”。 */
    state.rawList = cards.slice();

    /* 不在信息流里的：侧栏 / 推荐位 / 源站隐藏的缓存分组 / 广告位 */
    const before = cards.length;
    cards = cards.filter((c) => !inSideBox(c) && !hiddenByDisplay(c) && !isAdCard(c));

    /* 关注、好友圈下再剔掉“没关注的人”：这类卡片头部有「关注」按钮 */
    if (state.feed === "follow" || state.feed === "friend") {
      cards = cards.filter((c) => !followButtonIn(c));
    }

    /* 刚切过分组：源页面常把自己那一批旧卡片留在原地不换，
       直接采会立刻把上个分组的内容重新排回纸面（看着像“又跳回去了”）。
       判据不是“节点眼熟就算旧”，而是“整批原封不动”：
         · 节点还是那批、条数没变少、正文一字未改  → 微博根本没换组，整批丢掉等新的；
         · 节点少了一批 / 混进了新节点 / 正文改了  → 微博确实换了，照常采。 */
    if (state.swapAt && state.prevCards && state.prevCards.size) {
      const age = Date.now() - state.swapAt;
      if (age < 5000) {
        const prev = state.prevCards;
        const raw = state.rawList && state.rawList.length ? state.rawList : cards;
        const before = raw.length;
        let anyNew = false;
        for (let i = 0; i < raw.length; i++) {
          const c = raw[i];
          if (!prev.has(c)) {
            anyNew = true;
            break;
          }
          let now = "";
          try {
            now = normText(c.textContent).slice(0, 40);
          } catch (e) {
            anyNew = true;
            break;
          }
          if (now !== prev.get(c)) {
            anyNew = true;
            break;
          }
        }
        if (!anyNew && before >= prev.size) cards = [];
        else {
          state.prevCards = null;
          state.swapAt = 0;
        }
      } else {
        state.prevCards = null;
        state.swapAt = 0;
      }
    }

    /* popup 里能看到剔了几条，方便判断过滤是真生效还是源页面本来就没内容 */
    state.skipped = before - cards.length;
    return cards;
  }

  /* ============================================================
     4. 渲染
     ============================================================ */
  function render() {
    const doc = ensureDoc();
    const flow = state.flow;

    /* 首屏还没点过分组标签：先问源页面现在是哪个分组。
       问不出来就按“关注”算 —— 微博首页默认落在关注流，
       这样首屏也会剔掉插进来的推荐卡。 */
    if (!state.feed) {
      const k = activeFeedKey();
      state.feed = k || "follow";
      if (k) markFeedTab(k);
    }

    const cards = collectCards();

    /* SPA 换页：卡片全都不在了 → 清空重画 */
    if (state.cards.length && !state.cards.some((c) => c.isConnected)) {
      flow.innerHTML = "";
      state.cards = [];
      state.count = 0;
      state.figs = 0;
      state.words = 0;
      state.epoch++;
      secBuckets.clear();
      state.dups = 0;
    }

    state.srcCards = cards.length;

    if (!cards.length) {
      const switching = state.feedAt && Date.now() - state.feedAt < 6000;
      if (switching) {
        if (!flow.querySelector(".wbw-loading")) {
          flow.innerHTML = "";
          renderPending("正在加载…");
        }
      } else if (!flow.querySelector(".wbw-empty")) {
        flow.innerHTML = "";
        state.count = 0;
        state.figs = 0;
        state.words = 0;
        renderEmpty(flow);
      }
      updateWordCount();
      return;
    }

    cards.forEach((card) => {
      /* 折叠的长微博：先替用户点掉源页面的“展开全文”，
         点完正文会补长，下面靠长度差认出来并就地替换 */
      maybeExpand(card);

      const fp = fingerprint(card);
      if (!fp) return;

      const prevKey = card.__wbwSig;
      let owner = null;
      if (prevKey) {
        const arr = secBuckets.get(prevKey) || [];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i].__wbwCard === card && arr[i].isConnected) {
            owner = arr[i];
            break;
          }
        }
      }
      if (owner) {
        /* 同一张卡片：内容可能刚被补长，就地更新正文，不重复插入 */
        if (fp.len > (owner.__wbwBodyLen || 0) + 4) refreshSection(owner, card, fp);
        card.__wbwSec = state.epoch;
        syncMore(owner, card);
        return;
      }
      if (card.__wbwSec === state.epoch) return;

      /* 同一前缀下找“同一篇”的既有 section */
      const arr = secBuckets.get(fp.key) || [];
      let dup = null;
      for (let i = 0; i < arr.length; i++) {
        if (!arr[i].isConnected) continue;
        if (samePost(arr[i].__wbwNorm || "", fp.norm)) {
          dup = arr[i];
          break;
        }
      }
      if (dup) {
        /* 同一内容来自另一个 DOM 节点：纸面上已经在的那一篇说了算。
           若这一份被展开得更长，就让它接管正文，否则直接跳过。 */
        if (fp.len > (dup.__wbwBodyLen || 0) + 4) {
          dup.__wbwCard = card;
          refreshSection(dup, card, fp);
          syncMore(dup, card);
        }
        card.__wbwSec = state.epoch;
        card.__wbwSig = fp.key;
        state.dups++;
        return;
      }

      const sec = buildSection(card, fp);
      if (!sec) return;
      sec.__wbwCard = card;
      sec.__wbwSig = fp.key;
      sec.__wbwLen = normText(sec.textContent).length;
      sec.__wbwBodyLen = fp.len;
      sec.__wbwNorm = fp.norm;
      card.__wbwSec = state.epoch;
      card.__wbwSig = fp.key;
      bucketOf(fp.key).push(sec);
      flow.appendChild(sec);
      state.count++;
      /* 字数增量累加，不再每轮去读整篇 textContent */
      state.words += sec.__wbwLen;
      syncMore(sec, card);
    });

    /* 卡片在、但一篇都没排出来（切组后源页面还没吐正文、或结构变了）：
       绝不能把纸留白。这里刻意"没有就不写"，避免每轮重写 DOM
       反过来触发 MutationObserver，把自己拖进死循环。 */
    if (!state.count) {
      if (!flow.querySelector(".wbw-loading,.wbw-empty")) {
        const switching = state.feedAt && Date.now() - state.feedAt < 9000;
        if (switching) renderPending("正在加载…");
        else {
          state.words = 0;
          renderEmpty(flow);
        }
      }
      updateWordCount();
      return;
    }

    flow.querySelectorAll(".wbw-empty,.wbw-loading").forEach((n) => n.remove());

    state.cards = cards;
    syncAccount();
    syncFeedActive();
    updateWordCount();
  }

  /* 源页面自己切换了分组（比如点了微博原生的 tab），菜单栏跟着亮 */
  let feedSyncAt = 0;
  function syncFeedActive() {
    if (Date.now() - feedSyncAt < 3000) return;
    feedSyncAt = Date.now();
    const key = activeFeedKey();
    if (!key || key === state.feed) return;
    state.feed = key;
    state.feedAt = 0;
    markFeedTab(key);
  }

  function updateWordCount() {
    const box = document.getElementById("wbw-words");
    if (!box) return;
    box.textContent = "字数 " + state.words;
  }

  /* ---------------- 标题 / 图标 ---------------- */
  function setTitle(on) {
    document.title = on ? DOC_TITLE + ".docx - Word" : state.origTitle;
  }
  function setIcon(on) {
    const links = document.querySelectorAll('link[rel*="icon"]');
    if (on) {
      if (!links.length) {
        const l = document.createElement("link");
        l.rel = "shortcut icon";
        l.href = WORD_ICON;
        document.head.appendChild(l);
      } else {
        links.forEach((l) => {
          if (!l.dataset.wbwOrig) l.dataset.wbwOrig = l.href;
          l.href = WORD_ICON;
        });
      }
    } else {
      links.forEach((l) => {
        if (l.dataset.wbwOrig) l.href = l.dataset.wbwOrig;
      });
    }
  }

  /* ---------------- 开关 ---------------- */
  function setOn(on, persist) {
    state.on = !!on;
    document.documentElement.classList.toggle("wbw-on", state.on);
    if (state.on) document.documentElement.removeAttribute("data-wbw-off");
    else document.documentElement.setAttribute("data-wbw-off", "1");
    setTitle(state.on);
    setIcon(state.on);

    if (state.on) {
      buildShell();
      concealSource();
      render();
    } else {
      closeLightbox();
      const b = document.getElementById("wbw-boss");
      if (b) b.classList.remove("on");
      restoreSource();
      const doc = document.getElementById("wbw-doc");
      if (doc) doc.remove();
      const sp = document.getElementById("wbw-spacer");
      if (sp) sp.remove();
      state.doc = null;
      state.flow = null;
      state.cards = [];
      state.count = 0;
      state.words = 0;
      state.figs = 0;
      state.srcCards = 0;
      secBuckets.clear();
      state.dups = 0;
    }

    if (persist && typeof chrome !== "undefined" && chrome.storage) {
      chrome.storage.local.set({ wbwEnabled: state.on });
    }
  }

  function boss(on) {
    const b = document.getElementById("wbw-boss");
    if (!b) return;
    b.classList.toggle("on", on == null ? !b.classList.contains("on") : !!on);
  }

  /* ---------------- 增量观察 ----------------
     微博的 DOM 每秒都在抖，回调里先按"有没有新增元素"过滤；
     新增的确实是信息流卡片时，下一帧就排版，不再等防抖。 */
  function hasCard(n) {
    if (!n || n.nodeType !== 1) return false;
    for (let i = 0; i < S.card.length; i++) {
      try {
        if (n.matches && n.matches(S.card[i])) return true;
      } catch (e) {}
      try {
        if (n.querySelector && n.querySelector(S.card[i])) return true;
      } catch (e) {}
    }
    return false;
  }

  let timer = null;
  let rafPending = false;
  const obs = new MutationObserver((records) => {
    if (!state.on) return;
    let fresh = false;
    let cardish = false;
    for (let i = 0; i < records.length && !fresh; i++) {
      const r = records[i];
      if (r.type !== "childList") continue;
      const added = r.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const n = added[j];
        if (n.nodeType !== 1) continue;
        if (n.id && n.id.indexOf("wbw-") === 0) continue;
        /* 新冒出来的根节点（登录弹层之类）也要按下去 */
        if (!n.closest || !n.closest("[data-wbw-src]")) {
          if (n.getAttribute("data-wbw-src") !== "1") n.setAttribute("data-wbw-src", "1");
        }
        fresh = true;
        if (!cardish) cardish = hasCard(n);
        break;
      }
    }
    if (!fresh) return;

    if (cardish) {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        if (state.on) render();
      });
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      render();
    }, 160);
  });

  /* ---------------- 催源页面加载更多 ----------------
     源页面只是被隐去，滚动位置还归它自己管。
     ① 提前量：离底部还有 1600px 就开始催，不等真到底；
     ② 有"加载更多"按钮就先点它，比推滚动条快得多；
     ③ 节流 240ms，滑得快的时候能连续催好几次。 */
  const NUDGE_GAP = 200;
  const NUDGE_AHEAD = 2400;

  function srcRoots() {
    return document.querySelectorAll("[data-wbw-src]");
  }

  const ACT_SEL =
    'a,button,[role="button"],[class*="btn"],[class*="Btn"],[class*="login"],[class*="Login"],[class*="regist"],[class*="Regist"]';

  function findSourceAction(re) {
    const roots = srcRoots();
    for (let i = 0; i < roots.length; i++) {
      let list;
      try {
        list = roots[i].querySelectorAll(ACT_SEL);
      } catch (e) {
        continue;
      }
      for (let j = 0; j < list.length; j++) {
        const n = list[j];
        const t = (n.textContent || "").trim();
        if (!t || t.length > 8) continue;
        if (!re.test(t)) continue;
        if (n.querySelector(ACT_SEL)) continue;
        return n;
      }
    }
    return null;
  }

  function loadMoreNode() {
    return findSourceAction(/^(加载更多|查看更多|点击加载更多|更多内容|展开更多)$/);
  }

  /* ============================================================
     分组切换：关注 / 推荐 / 最新微博 / 好友圈
     点在 Word 菜单栏的标签上，动作落到微博首页自己的 tab 上，
     切完清空文档、等源页面把新卡片吐出来再重排。
     ============================================================ */
  const CARD_SEL = S.card.join(",");

  /* ---------------- 分组标签的安全校验 ----------------
     血的教训：「关注」这个分组标签的文字，和页面上真实「关注」按钮的文字一模一样。
     微博首页到处都是关注按钮（侧栏推荐人、卡片头部、关注推荐位），
     它们的尺寸更小、排序更靠前，于是被当成 tab 点下去：
     分组没切过去（看起来像“又跳回原分组”），账号却真的关注了陌生人。
     从此点任何分组标签之前，先过下面三道闸。 */

  const FOLLOW_TXT_RE = /^[+＋]?\s*(关注|关注他|关注她|添加关注|已关注|互相关注|取消关注)$/;

  /* 节点自己或近亲带 follow / button 特征 = 会改账号状态的控件 */
  function looksLikeFollowButton(n) {
    if (!n || n.nodeType !== 1) return false;
    let p = n,
      d = 0;
    while (p && p.nodeType === 1 && d < 4) {
      try {
        if (p.tagName === "BUTTON") return true;
        const sig = String(p.className || "") + " " + String(p.getAttribute("action-type") || "");
        if (/follow/i.test(sig)) return true;
      } catch (e) {}
      p = p.parentElement;
      d++;
    }
    return false;
  }

  const TAB_ZONE_RE =
    /(^|[-_ ])(tab|tabs|tablist|tabbar|nav|navbar|channel|header|menu|feedlist|feednav|topnav|midnav)([-_ ]|$)/i;

  /* 成排出现的同类短标签，是 tab 栏最稳的结构特征（比 class 名可靠） */
  function inTabRow(n) {
    try {
      const p = n.parentElement;
      if (!p || p.nodeType !== 1 || p.children.length < 2) return false;
      const cls = String(n.className || "");
      let alike = 0;
      let labelish = 0;
      for (let i = 0; i < p.children.length; i++) {
        const s = p.children[i];
        if (s.nodeType !== 1) continue;
        const st = (s.textContent || "").trim();
        if (st && st.length <= 6) labelish++;
        if (s.tagName === n.tagName && String(s.className || "") === cls) alike++;
      }
      return alike >= 2 && labelish >= 2;
    } catch (e) {
      return false;
    }
  }

  /* 同一排兄弟里还坐着别的分组（推荐 / 最新 / 好友圈）——
     这是“这里是分组栏”最硬的证据，改版改 class 也拆不掉。
     真实的「关注」按钮旁边不可能并排放着“推荐/最新/好友圈”。 */
  function inFeedRow(n) {
    try {
      const p = n.parentElement;
      if (!p || p.nodeType !== 1 || p.children.length < 2) return false;
      for (let i = 0; i < p.children.length; i++) {
        const s = p.children[i];
        if (s === n || s.nodeType !== 1) continue;
        const st = (s.textContent || "").trim();
        if (!st || st.length > 6) continue;
        for (let k = 0; k < FEEDS.length; k++) {
          if (FEEDS[k].re.test(st)) return true;
        }
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  /* 往上 7 层找“这是不是一条 tab 栏”的证据 */
  function isTabZone(n) {
    let p = n,
      d = 0;
    while (p && p.nodeType === 1 && d < 7) {
      try {
        if (p.getAttribute("role") === "tab" || p.getAttribute("role") === "tablist") return true;
        if (p.hasAttribute && p.hasAttribute("aria-selected")) return true;
        const sig = String(p.className || "") + " " + String(p.id || "");
        if (TAB_ZONE_RE.test(sig)) return true;
      } catch (e) {}
      p = p.parentElement;
      d++;
    }
    return inTabRow(n) || inFeedRow(n);
  }

  /* 这个节点能不能安全地当成 key 分组的标签点下去 */
  function safeFeedTarget(n, key) {
    if (!n || n.nodeType !== 1) return false;
    const f = feedRe(key);
    if (!f) return false;
    let t = "";
    try {
      t = (n.textContent || "").trim();
    } catch (e) {
      return false;
    }
    if (!t || t.length > 6) return false;
    if (!f.test(t)) return false;
    try {
      if (n.closest(CARD_SEL)) return false; /* 卡片里的按钮 */
      if (inSideBox(n)) return false; /* 侧栏、推荐位、热榜 */
    } catch (e) {
      return false;
    }
    /* 硬闸：任何 button / follow 控件一律不点，宁可切不过去 */
    if (looksLikeFollowButton(n)) return false;
    /* 「关注」歧义最大：必须能证明它待在 tab 栏里，否则绝不点 */
    if (FOLLOW_TXT_RE.test(t) && !isTabZone(n)) return false;
    if (!isTabZone(n)) {
      /* 非 tab 栏里的同名文字，只认指向首页/分组路由的站内链接 */
      let href = "";
      try {
        href = n.getAttribute("href") || (n.querySelector("a") && n.querySelector("a").getAttribute("href")) || "";
      } catch (e) {}
      if (!/^(https?:)?\/\/(www\.|s\.)?weibo\.com(\/)?(\?|$|#)|^\/\?|^\/$/.test(href)) return false;
    }
    return true;
  }

  function feedRe(key) {
    for (let i = 0; i < FEEDS.length; i++) if (FEEDS[i].key === key) return FEEDS[i].re;
    return null;
  }

  /* 在源页面里找对应的分组标签：文本完全吻合、够小、不在卡片里，
     再按“像不像 tab”打分。一次扫描把四个都找出来，缓存 1.5 秒，
     免得每轮渲染都去翻一遍微博那棵大 DOM。 */
  let tabMap = null;
  let tabMapAt = 0;

  function buildTabMap() {
    const map = {};
    FEEDS.forEach((f) => {
      map[f.key] = [];
    });

    const roots = srcRoots();
    for (let i = 0; i < roots.length; i++) {
      let list;
      try {
        list = roots[i].querySelectorAll('[role="tab"],a,li,span,div');
      } catch (e) {
        continue;
      }
      const max = Math.min(list.length, 1500);
      for (let j = 0; j < max; j++) {
        const n = list[j];
        const t = (n.textContent || "").trim();
        if (!t || t.length > 6) continue;
        try {
          if (n.closest(CARD_SEL)) continue; /* 卡片里的“关注”按钮不算 */
          if (n.closest("#wbw-shell,#wbw-statusbar,#wbw-doc")) continue;
        } catch (e) {
          continue;
        }
        if (n.children.length > 2) continue;
        const r = n.getBoundingClientRect();
        /* 尺寸异常大的就不是标签，是容器；拿不到尺寸（隐藏/无布局）时不拦 */
        if (r.height > 64 || r.width > 260) continue;

        const cls = String(n.className || "") + " " + String((n.parentElement && n.parentElement.className) || "");
        let base = 0;
        if (n.getAttribute("role") === "tab") base += 4;
        if (/tab|nav|channel|header|menu|feedlist/i.test(cls)) base += 2;
        if (n.getAttribute("aria-selected") != null) base += 2;
        if (/(^|[\s_-])(on|active|cur|current|selected)([\s_-]|$)/i.test(cls)) base += 1;
        base += 1 - Math.min(r.width, 260) / 520;

        for (let k = 0; k < FEEDS.length; k++) {
          const f = FEEDS[k];
          if (!f.re.test(t)) continue;
          /* 过了文字这一关还不算数：必须通过安全校验，
             把「关注」按钮、侧栏链接、推荐位整批挡在候选之外 */
          if (!safeFeedTarget(n, f.key)) continue;
          const bonus = isTabZone(n) ? 5 : 0;
          /* 同一分组可能有好几个同名节点（顶部 tab、左侧导航、页脚链接），
             全留着按“像不像 tab”排序，点错了还能换下一个 */
          map[f.key].push({ n: n, s: base + bonus });
        }
      }
    }

    FEEDS.forEach((f) => {
      const seen = [];
      map[f.key] = map[f.key]
        .sort((a, b) => b.s - a.s)
        .map((x) => x.n)
        .filter((n) => (seen.indexOf(n) < 0 ? (seen.push(n), true) : false));
    });

    tabMap = map;
    tabMapAt = Date.now();
    return map;
  }

  function tabList(key) {
    if (!tabMap || Date.now() - tabMapAt > 1500) buildTabMap();
    const list = (tabMap && tabMap[key]) || null;
    return list && list.length ? list : [];
  }

  function feedTabNode(key) {
    return tabList(key)[0] || null;
  }

  /* 源页面现在停在哪个分组：把每个分组的每个候选都看一遍，
     按“激活态证据强度”取最高的那个。以前只看第一个候选，
     而第一个候选可能压根不是 tab，整段判断就跟着错。 */
  function activeFeedKey() {
    let best = "";
    let bestScore = 0;
    for (let i = 0; i < FEEDS.length; i++) {
      const f = FEEDS[i];
      const list = tabList(f.key);
      for (let j = 0; j < list.length; j++) {
        const n = list[j];
        if (!n || n.isConnected === false) continue;
        const cls =
          String(n.className || "") + " " + String((n.parentElement && n.parentElement.className) || "");
        let s = 0;
        if (n.getAttribute("aria-selected") === "true") s += 4;
        if (n.getAttribute("aria-current") === "page") s += 3;
        if (/(^|[\s_-])(on|active|cur|current|selected)([\s_-]|\s|$)/i.test(cls)) s += 2;
        if (isTabZone(n)) s += 2;
        if (s > bestScore) {
          bestScore = s;
          best = f.key;
        }
      }
    }
    return best;
  }

  function markFeedTab(key) {
    document.querySelectorAll("#wbw-shell .wbw-feedtab").forEach((n) => {
      n.classList.toggle("on", n.getAttribute("data-feed") === key);
    });
  }

  /* 旧分组卡片的文本快照。内容一字未变 = 微博还没换，别把它当新内容排回去。 */
  function snapshotCards(list) {
    const map = new Map();
    (list || []).forEach((c) => {
      if (!c || !c.isConnected) return;
      try {
        map.set(c, normText(c.textContent).slice(0, 40));
      } catch (e) {}
    });
    return map;
  }

  function clearDoc(prevCards, presetSnap) {
    if (state.flow) state.flow.innerHTML = "";
    /* 快照必须在点分组之前拍：点完源页面会同步搬走节点，
       那之后再快照就只剩“还没被搬走的那一两张”，判据全废。 */
    state.prevCards = presetSnap || snapshotCards(prevCards || state.cards);
    state.swapAt = Date.now();
    state.cards = [];
    state.count = 0;
    state.figs = 0;
    state.words = 0;
    state.more = null;
    /* 换一轮：旧卡片的排版标记全部作废，切回来能重新排一遍 */
    state.epoch++;
    secBuckets.clear();
    state.dups = 0;
    lastRatio = -1;
    const doc = document.getElementById("wbw-doc");
    if (doc) doc.scrollTop = 0;
  }

  function renderPending(text) {
    const flow = state.flow;
    if (!flow) return;
    if (flow.querySelector(".wbw-loading")) {
      flow.querySelector(".wbw-loading").textContent = text;
      return;
    }
    flow.appendChild(el("div", "wbw-loading", text));
  }

  /* ---------------- 兜底闸门 ----------------
     自动点击期间，除了“我这一下本来就要点的那个 tab”，
     任何落到 button / 关注控件 / “关注”二字上的点击，一律就地掐断。
     选择器哪天又被微博改版绕过，这一层也不会让账号被莫名关注。 */
  let pendingTab = null;
  let guardInstalled = false;

  function installClickGuard() {
    if (guardInstalled) return;
    guardInstalled = true;
    document.addEventListener(
      "click",
      (ev) => {
        if (!autoClicking) return;
        const t = ev.target;
        if (!t || t.nodeType !== 1) return;
        if (pendingTab && (t === pendingTab || (pendingTab.contains && pendingTab.contains(t)))) return;
        let txt = "";
        try {
          txt = (t.textContent || "").trim();
        } catch (e) {}
        const risky =
          looksLikeFollowButton(t) || (txt.length <= 8 && FOLLOW_TXT_RE.test(txt));
        if (!risky) return;
        try {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        } catch (e) {}
        state.blocked++;
      },
      true
    );
  }

  /* 找到并点一下源页面的同名分组。
     微博切分组后会把 tab 节点重建，缓存的旧节点点上去是空的，
     所以节点一旦断开就强制重建映射再取一次。
     点之前再过一遍安全校验；同一个 tab 节点只点一次（WeakSet），
     杜绝反复点同一处把「关注」按钮一路点下去。 */
  let clickedTabs = typeof WeakSet === "function" ? new WeakSet() : null;
  let autoClicking = false;

  function clickFeedTab(key, idx) {
    const at = idx || 0;
    let list = tabList(key);
    if (!list.length) return null;
    let node = list[Math.min(at, list.length - 1)];
    if (node && node.isConnected === false) {
      tabMap = null;
      tabMapAt = 0;
      list = tabList(key);
      node = list[Math.min(at, list.length - 1)] || null;
    }
    if (!node) return null;
    /* 最后一米：真点之前再验一遍，绝不把「关注」按钮递到 click 上 */
    if (!safeFeedTarget(node, key)) {
      state.blocked++;
      return null;
    }
    /* 一个分组动作只触发一次 click。旧代码连续点击外层节点和内部链接，
       可能让微博重复执行路由切换，造成切过去又切回。 */
    const inner = node.querySelector && node.querySelector('a[href], [role="tab"]');
    const target = inner && inner !== node && !looksLikeFollowButton(inner) ? inner : node;
    if (!safeFeedTarget(target, key)) {
      state.blocked++;
      return null;
    }
    if (clickedTabs && clickedTabs.has(target)) return target;
    if (clickedTabs) clickedTabs.add(target);

    autoClicking = true;
    pendingTab = target;
    try {
      target.click();
    } catch (e) {} finally {
      setTimeout(() => {
        autoClicking = false;
        pendingTab = null;
      }, 80);
    }
    return node;
  }

  /* 切组之后微博要过一会儿才把新卡片吐出来，多试几轮；
     第一轮没成，重建映射再点一次（tab 节点常被重建）。
     这里刻意不“换下一个候选”——同名候选里混着「关注」按钮，
     轮换等于连续把人关注一遍。找不到安全候选就直接报不可用。 */
  let switchTimer = null;
  function switchFeed(key) {
    if (!key || !state.flow) return;
    if (switchTimer) {
      clearTimeout(switchTimer);
      switchTimer = null;
    }
    const prevFeed = state.feed;
    state.feed = key;
    state.feedAt = Date.now();
    markFeedTab(key);
    /* 每次切组是一次独立会话：同一节点在本会话内只点一次 */
    clickedTabs = new WeakSet();

    const oldCards = state.cards.slice();
    const snap = snapshotCards(state.rawList && state.rawList.length ? state.rawList : oldCards);
    const node = clickFeedTab(key, 0);
    clearDoc(oldCards, snap);

    /* 找不到任何通过安全校验的分组标签：不硬点、不留白，
       把菜单栏亮着的分组退回真实分组，并说清楚是怎么回事 */
    if (!node) {
      const back = activeFeedKey() || prevFeed;
      state.feed = back || "";
      state.feedAt = 0;
      state.swapAt = 0;
      state.prevCards = null;
      markFeedTab(state.feed);
      renderPending("该分组暂不可用");
      state.epoch++;
      secBuckets.clear();
      render();
      return;
    }
    renderPending("正在加载…");

    let round = 0;
    const giveUp = () => {
      if (state.count) return;
      if (!state.flow) return;
      if (state.flow.querySelector(".wbw-empty")) return;
      const cur = activeFeedKey();
      /* 微博压根没切过去（点的不是真 tab）：诚实地退回来，
         把高亮落回实际分组，把切之前的纸面恢复，不假装切成功 */
      if (cur && cur !== key && prevFeed) {
        state.feed = cur;
        state.feedAt = 0;
        state.swapAt = 0;
        state.prevCards = null;
        state.flow.innerHTML = "";
        state.epoch++;
        secBuckets.clear();
        state.count = 0;
        state.figs = 0;
        state.words = 0;
        markFeedTab(cur);
        render();
        return;
      }
      state.flow.innerHTML = "";
      state.words = 0;
      renderEmpty(state.flow);
      updateWordCount();
    };
    const tick = () => {
      switchTimer = null;
      if (!state.on) return;
      render();
      if (state.count > 0) return;
      round++;
      /* 第 6 / 10 轮各补点一次：微博切分组会把 tab 节点重建，
         缓存下来的旧节点点上去是空的。只用安全候选，不轮换。 */
      if (round === 5 || round === 8) {
        tabMap = null;
        tabMapAt = 0;
        /* 明确重试时重置本轮点击记录；每次点击仍会重新执行 safeFeedTarget 校验。 */
        clickedTabs = new WeakSet();
        const again = clickFeedTab(key, 0);
        if (!again) {
          giveUp();
          return;
        }
        renderPending("正在加载…");
      }
      if (round < 12) {
        switchTimer = setTimeout(tick, 420);
      } else {
        giveUp();
      }
    };
    switchTimer = setTimeout(tick, 260);
  }

  /* 找源页面上真的能滚的容器：
     ① 从我们已知卡片的祖先链往上找 —— 信息流容器一定在这条链上，
        比在整页里盲扫前几百个 div 准得多（旧实现就是卡在这里）；
     ② 再把源根节点补上（有的版式根节点自己就是滚动容器）；
     ③ window / documentElement 单独处理。 */
  function isScroller(n) {
    try {
      if (!n || n.nodeType !== 1) return false;
      if (n.clientHeight < 90) return false;
      return n.scrollHeight > n.clientHeight + 60;
    } catch (e) {
      return false;
    }
  }

  function sourceScrollers() {
    const out = [];
    const add = (n) => {
      if (isScroller(n) && out.indexOf(n) < 0) out.push(n);
    };
    const live = state.cards.filter((c) => c && c.isConnected);
    const seed = live[live.length - 1] || live[0];
    if (seed) {
      let p = seed.parentElement;
      for (let i = 0; p && p !== document.body && i < 26; i++) {
        add(p);
        p = p.parentElement;
      }
    }
    const roots = srcRoots();
    for (let i = 0; i < roots.length; i++) add(roots[i]);
    state.scrollers = out.length;
    return out;
  }

  function fireScroll(n) {
    try {
      n.dispatchEvent(new Event("scroll", { bubbles: false }));
    } catch (e) {}
  }

  /* 我们文档滚到哪儿，源页面就滚到同样的比例。
     微博的加载更多听的是它自己那套滚动信号 —— 只把 scrollTop 拨到底
     它不会理会，必须真的把每一级滚动容器（含 window）一起带过去，并派发 scroll。 */
  function scrollRatio() {
    const doc = document.getElementById("wbw-doc");
    if (doc) {
      const max = doc.scrollHeight - doc.clientHeight;
      if (max > 0) return Math.max(0, Math.min(1, doc.scrollTop / max));
    }
    const se = document.scrollingElement || document.documentElement;
    const max2 = se.scrollHeight - window.innerHeight;
    return max2 > 0 ? Math.max(0, Math.min(1, (window.scrollY || se.scrollTop) / max2)) : 1;
  }

  let lastRatio = -1;
  function driveSource(ratio, force) {
    if (!force && Math.abs(ratio - lastRatio) < 0.02) return;
    lastRatio = ratio;
    const list = sourceScrollers();
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const max = n.scrollHeight - n.clientHeight;
      try {
        n.scrollTop = Math.round(max * ratio);
      } catch (e) {}
      fireScroll(n);
    }
    const se = document.scrollingElement || document.documentElement;
    try {
      window.scrollTo(0, Math.round((se.scrollHeight - window.innerHeight) * ratio));
    } catch (e) {}
    fireScroll(document);
    fireScroll(window);
  }

  /* 冲到最底：分四步走，像人连续滑一下，而不是一瞬间跳到底 */
  let sweeping = false;
  function sweepToBottom() {
    if (sweeping) return;
    sweeping = true;
    let step = 0;
    const timer = setInterval(() => {
      step++;
      driveSource(step / 4, true);
      if (step >= 4) {
        clearInterval(timer);
        sweeping = false;
        lastRatio = 1;
      }
    }, 130);
  }

  let nudgeAt = 0;
  let nudgeAgain = 0;
  const clickedAt = new WeakMap();

  function nudgeSource(deep) {
    /* 已经排了三百条就别再往下吞了，够看 */
    if (state.count >= 300) return;
    const now = Date.now();
    if (now - nudgeAt < NUDGE_GAP) {
      if (!nudgeAgain) {
        nudgeAgain = setTimeout(() => {
          nudgeAgain = 0;
          if (state.on) nudgeSource(deep);
        }, NUDGE_GAP + 60);
      }
      return;
    }
    nudgeAt = now;

    /* a. 先把源页面的滚动位置同步成我们的比例；到我们底部了就冲到底 */
    const ratio = scrollRatio();
    const atEnd = deep || ratio > 0.96;
    driveSource(atEnd ? 1 : ratio, atEnd);
    if (atEnd) sweepToBottom();

    /* b. 有“加载更多”按钮就顺手点一下 */
    const more = state.more && state.more.isConnected ? state.more : loadMoreNode();
    state.more = more;
    if (more) {
      const last = clickedAt.get(more) || 0;
      if (now - last > 1800) {
        clickedAt.set(more, now);
        try {
          more.click();
        } catch (e) {}
      }
    }
  }

  /* 离底部还有多远（文档层现在自己滚，统一按文档层算） */
  function remainToBottom() {
    const doc = document.getElementById("wbw-doc");
    if (doc) return doc.scrollHeight - doc.scrollTop - doc.clientHeight;
    return document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
  }

  function nearBottom() {
    if (!state.on) return;
    if (!document.getElementById("wbw-doc")) return;
    const room = remainToBottom();
    if (room < NUDGE_AHEAD) nudgeSource(room < 240);
  }

  window.addEventListener("scroll", nearBottom, { passive: true });

  /* 心跳：停住不动也继续催；顺手把新卡片捞进来 */
  setInterval(() => {
    if (!state.on) return;
    if (document.hidden) return;
    nearBottom();
  }, 500);

  /* ---------------- 启动 ----------------
     首屏微博通常只挂几条，它要人“滑一下”才继续加载。
     开页面后先替它滑几轮，用户还没滑，内容就已经在纸上了。 */
  function warmup() {
    let round = 0;
    let still = 0;
    let last = -1;
    const timer = setInterval(() => {
      round++;
      if (!state.on || document.hidden) return;
      if (state.count >= 18 || still >= 10 || round > 45) {
        clearInterval(timer);
        return;
      }
      if (state.count === last) still++;
      else {
        still = 0;
        last = state.count;
      }
      nudgeSource(true);
      render();
    }, 700);
    setTimeout(() => {
      const k = activeFeedKey();
      if (k) {
        state.feed = k;
        markFeedTab(k);
      }
    }, 1400);
  }

  function boot() {
    buildShell();
    installClickGuard();
    const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
    const start = (enabled) => {
      setOn(enabled !== false, false);
      try {
        obs.observe(document.body, { childList: true, subtree: true });
      } catch (e) {}
      if (state.on) warmup();
    };
    if (hasChrome) {
      try {
        chrome.storage.local.get("wbwEnabled", (r) => {
          start(r && typeof r.wbwEnabled === "boolean" ? r.wbwEnabled : true);
        });
      } catch (e) {
        start(true);
      }
    } else {
      start(true);
    }
  }

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "x" || e.key === "X")) {
        e.preventDefault();
        setOn(!state.on, true);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        boss();
      } else if (e.altKey && (e.key === "l" || e.key === "L")) {
        /* 手动再要一批：自动催不动的时候按这个 */
        e.preventDefault();
        lastRatio = -1;
        nudgeSource(true);
        state.more = null;
      } else if (e.altKey && (e.key === "q" || e.key === "Q")) {
        const si = document.getElementById("wbw-search");
        if (si) {
          e.preventDefault();
          si.focus();
          si.select();
        }
      } else if (e.key === "Escape") {
        closeLightbox();
      }
    },
    true
  );

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, respond) => {
      if (msg === "wbw-status") {
        respond({ count: state.count, on: state.on, figs: state.figs, paper: !!state.doc, src: state.srcCards, scr: state.scrollers, feed: state.feed, dups: state.dups, skip: state.skipped, blocked: state.blocked });
      } else if (msg === "wbw-toggle") {
        setOn(!state.on, true);
        respond({ count: state.count, on: state.on, figs: state.figs, paper: !!state.doc, src: state.srcCards, scr: state.scrollers, feed: state.feed, dups: state.dups, skip: state.skipped, blocked: state.blocked });
      } else if (msg === "wbw-boss") {
        boss();
        respond({ ok: true });
      }
      return true;
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
