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
    /* 切组事务：from=切换前的分组，ok=内容是否已确认换成新分组。
       高亮锁定的前提是“内容真换了”；没换成（假切换/点歪）就回滚到 from，
       不能停在那个没切成的分组上。 */
    switchFrom: "",
    switchOk: false,
    switchSeq: 0,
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

  /* 内容指纹 → 同一篇微博的若干 section。
     微博经常把同一条微博挂两份 DOM（推荐流的“二次曝光”、虚拟列表的复用缓冲），
     逐节点排版就会在纸面上出现两遍。

     身份认三样，越靠前越硬：
       1. mblogid —— 同一条微博无论挂在几处，id 都一样，最可靠；
       2. 正文去掉行尾省略号后完全相同；
       3. 正文互为前缀（折叠版 vs 接口全文）。

     **绝不能把作者拼进桶的 key**：同一条微博的两份 DOM 里，昵称可能一份抓得到、
     一份抓不到（一份是「@昵称」、另一份只剩 UID），拼进 key 就会落进两个桶、
     永远比不到一起 —— 这是纸面重复最隐蔽的来源。 */
  const secBuckets = new Map();
  const SEC_INDEX = []; /* 已排出的 section，桶查不到时顺序兜底 */

  /* 去掉行尾省略号后的正文，用于比对。
     微博折叠正文的结尾就是「...」/「…」，它会让“截断版是全文的前缀”
     这条判据永远不成立（前缀里多出三个点），于是同一条被排两遍。 */
  function canonical(s) {
    return String(s == null ? "" : s).replace(/[.．。…⋯·\s]+$/, "");
  }

  /* 分桶 key：有 mblogid 就用 id，没有才退回正文前缀 */
  function identOf(fp) {
    if (fp.mid) return "m:" + fp.mid;
    return "t:" + canonical(fp.norm).slice(0, 60);
  }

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
    return sameCanon(canonical(a), canonical(b));
  }

  /* 已经去掉行尾省略号的两段正文，是不是同一篇。
     三层判据，从硬到软：
       1. 全等；
       2. 一条是另一条的前缀（折叠版 vs 全文）；
       3. 片段重合度 ≥ 85% —— 两份 DOM 的正文常只差几个字（一边表情转成了
          「[哈哈]」、另一边是纯文字，或一边多一个徽章字），字面不同但就是同一条。
     正文真的一模一样的两条不同微博有 mblogid 挡着，不会被并错
     （见 scanSamePost / dedupeFlow 里的 mid 判据）。 */
  const GRAM_MEMO = new Map(); /* 正文 → 3 字片段集合，反复比对时不必重算 */
  function gramsOf(s) {
    let set = GRAM_MEMO.get(s);
    if (set) return set;
    set = new Set();
    for (let i = 0; i + 3 <= s.length; i++) set.add(s.substr(i, 3));
    if (GRAM_MEMO.size > 600) GRAM_MEMO.clear();
    GRAM_MEMO.set(s, set);
    return set;
  }

  function sameCanon(x, y) {
    if (!x || !y) return x === y;
    if (x === y) return true;
    const short = x.length < y.length ? x : y;
    const long = x.length < y.length ? y : x;
    if (short.length >= 12 && long.indexOf(short) === 0) return true;
    if (short.length < 24) return false;
    if (short.length / long.length < 0.6) return false;
    const A = gramsOf(short);
    const B = gramsOf(long);
    if (!A.size) return false;
    let inter = 0;
    A.forEach((g) => {
      if (B.has(g)) inter++;
    });
    return inter / A.size >= 0.85;
  }

  /* 把一个 section 挂到（新的）身份桶下。
     这轮才拿到 mblogid 或接口全文时，身份会从「正文前缀」变成「id」，
     旧的桶要撤掉，否则下一次查新 key 查不到，同一条又会被排一遍。 */
  function fileSection(sec, key) {
    if (!sec || !key) return;
    const old = sec.__wbwSig;
    if (old && old !== key) {
      const arr = secBuckets.get(old);
      if (arr) {
        const i = arr.indexOf(sec);
        if (i >= 0) arr.splice(i, 1);
      }
    }
    const list = bucketOf(key);
    if (list.indexOf(sec) < 0) list.push(sec);
    sec.__wbwSig = key;
  }

  /* 桶里没查到时的兜底：按 mblogid / 正文顺序扫一遍已排出的 section */
  function scanSamePost(fp) {
    for (let i = 0; i < SEC_INDEX.length; i++) {
      const s = SEC_INDEX[i];
      if (!s || !s.isConnected) continue;
      if (fp.mid && s.__wbwMid && s.__wbwMid === fp.mid) return s;
      /* 两边都有 id 且不同 = 确实是两条不同的微博，正文再像也不能并 */
      if (fp.mid && s.__wbwMid && s.__wbwMid !== fp.mid) continue;
      if (samePost(s.__wbwNorm || "", fp.norm)) return s;
    }
    return null;
  }

  /* 微博首页的四个分组。key 要短，用于 data-feed。
     标签文字里不能带“微博”二字（那等于自己把品牌露出来），
     所以“最新微博”在菜单栏上写“最新”。 */
  /* 2026-12 真机诊断（popup「诊断分组标签」）确认：微博登录后的分组栏
     实际叫「全部关注 / 最新微博 / 特别关注 / 好友圈 / 悄悄关注」，
     全都是 <a href="/mygroups?gid=...">；旧的 /^(关注|关注流)$/ 精确匹配
     压根认不出「全部关注」，导致关注/推荐两项永远找不到节点、点不动。
     这里按真实名字补全别名（仍然精确匹配，避免把「特别关注/悄悄关注」
     这类别的分组也算进「关注」）。 */
  const FEEDS = [
    { key: "follow", label: "关注", re: /^(全部关注|关注|关注流|我的关注)$/ },
    /* 手机端有「推荐」，但 PC 网页版分组栏没有这一项。真机诊断确认它的
       对应位置是「特别关注」(<a href="/mygroups?gid=...">)，所以菜单第二项
       显示为「特别关注」，正则同时收「特别关注」和旧别名「推荐/发现」，
       前者打真机、后者兼容旧测试用的 mock 源页。 */
    { key: "recommend", label: "特别关注", re: /^(特别关注|特别关注流|推荐|推荐流|发现|热门|热门微博)$/ },
    { key: "latest", label: "最新", re: /^(最新微博|最新|实时微博|实时|最新动态)$/ },
    { key: "friend", label: "好友圈", re: /^(好友圈|好友|密友圈)$/ }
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
    '<div class="wbw-feedtab" data-feed="recommend">特别关注</div>' +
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
      '<span id="wbw-find" style="display:none;color:#0563c1"></span>' +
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

  /* ---------------- 标题栏里的"登录""共享""新建" ----------------
     这些是 Word 本身有的位置和样式，点了照旧走源页面的功能，
     所以未登录时也能在工具栏里登录，不用切回微博原貌。
     搜索框不走源页面：它做的是文档内查找（见 wireShell）。 */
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

    /* 搜索框 = Word 原本的「查找」：真的在文档里找，不往源页面塞值。
       以前是把关键词塞进微博自己的搜索框再按回车，可微博的搜索框
       不是普通 input（或干脆找不到），点了永远没反应。
       现在边输边过滤纸面上的条目，状态栏给出「命中 / 总数」。 */
    const si = document.getElementById("wbw-search");
    if (si) {
      let timer = 0;
      const applyFind = () => {
        const flow = state.flow;
        if (!flow) return;
        const qv = (si.value || "").trim().toLowerCase();
        let secs = [];
        try {
          secs = Array.prototype.slice.call(flow.querySelectorAll(".wbw-sec"));
        } catch (e) {}
        let hit = 0;
        secs.forEach((n) => {
          if (!qv) {
            n.classList.remove("wbw-off");
            return;
          }
          const t = (n.textContent || "").toLowerCase();
          const on = t.indexOf(qv) >= 0;
          if (on) hit++;
          n.classList.toggle("wbw-off", !on);
        });
        const box = document.getElementById("wbw-find");
        if (box) {
          box.textContent = qv ? "找到 " + hit + " / " + secs.length + " 处" : "";
          box.style.display = qv ? "" : "none";
        }
      };
      si.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(applyFind, 200);
      });
      si.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          ev.stopPropagation();
          clearTimeout(timer);
          applyFind();
        } else if (ev.key === "Escape") {
          si.value = "";
          applyFind();
          si.blur();
        }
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
  /* 正文扁平化：微博正文里 <div> / <p> / <br> 混着用，每层又各自带
     margin / line-height，克隆进文档后各段高度不一致，一眼看过去就是
     "间距忽大忽小"。这里把整棵正文按「块边界」切成段落，统一输出成
     一层 <p>：段间距只由我们的一条 CSS 决定，绝对均匀。
     inline 元素（@链接、话题、加粗）整棵保留，不影响可读性。 */
  const PARA_BLOCK =
    /^(DIV|SECTION|ARTICLE|P|BLOCKQUOTE|LI|UL|OL|H[1-6]|FIGURE|HEADER|FOOTER|ASIDE|MAIN|NAV|TABLE|TBODY|TR|TD|DL|DT|DD|FORM|FIELDSET|DETAILS|SUMMARY|HR)$/;

  function toParagraphs(root) {
    const frag = document.createDocumentFragment();
    let cur = null;
    const push = (node) => {
      if (!cur) cur = [];
      cur.push(node);
    };
    const flush = () => {
      const seg = cur;
      cur = null;
      if (!seg || !seg.length) return;
      while (seg.length && seg[0].nodeType === 3 && !String(seg[0].nodeValue || "").trim()) seg.shift();
      while (seg.length && seg[seg.length - 1].nodeType === 3 && !String(seg[seg.length - 1].nodeValue || "").trim()) seg.pop();
      if (!seg.length) return;
      const text = seg.map((n) => (n.textContent == null ? "" : n.textContent)).join("").replace(/[\s\u200b-\u200f\ufeff\u00a0]/g, "");
      const hasLink = seg.some((n) => n.nodeType === 1 && n.querySelector && n.querySelector("a[href]"));
      if (!text && !hasLink) return; /* 空壳段落一律不出 */
      const p = document.createElement("p");
      p.className = "wbw-p";
      seg.forEach((n) => p.appendChild(n));
      frag.appendChild(p);
    };
    const walk = (box) => {
      Array.prototype.slice.call(box.childNodes).forEach((n) => {
        if (n.nodeType === 3) {
          const t = String(n.nodeValue == null ? "" : n.nodeValue).replace(/[\r\n\t]+/g, " ");
          push(document.createTextNode(t));
          return;
        }
        if (n.nodeType !== 1) return;
        const tag = n.nodeName;
        if (tag === "BR") {
          flush();
          return;
        }
        if (PARA_BLOCK.test(tag)) {
          flush();
          walk(n);
          flush();
          return;
        }
        push(n); /* inline 整棵搬进当前段落 */
      });
    };
    walk(root);
    flush();
    return frag;
  }

  /* 正文重建：只留文字，段落完全由我们自己生成。
     1.9.8 / 1.9.9 都是"克隆原 DOM 再清理空节点"，可源站正文里的
     <p><br></p>、行内 margin/padding、-webkit-line-clamp 千奇百怪，
     永远清不干净，纸上间距就永远忽大忽小。
     这一版彻底不克隆结构：把正文节点走一遍只收文字
     （<br> 与块级边界算换行，表情图取 alt），再按行切成 <p>。
     一段一个 <p>，段间距只由一条 CSS 决定，数学上不可能不均匀。 */
  const TEXT_SKIP_SEL =
    '[class*="Feed_control"],[class*="toolbar"],[class*="card-act"],[class*="head-info"],' +
    '[class*="Feed_head"],footer,script,style,noscript,[data-wbw-owned],.wbw-hide,.wbw-emo';

  /* 清一遍：去掉界面模块、表情图换回文字、删掉媒体与「展开/收起」这类操作字。
     源页面节点和接口返回的 HTML 都走这一套，保证纸上只有正文。 */
  function prepBox(box) {
    try {
      box.querySelectorAll(TEXT_SKIP_SEL).forEach((n) => n.remove());
    } catch (e) {}

    /* 表情图 → 文字；其它图一律不带到纸上 */
    box.querySelectorAll("img").forEach((img) => {
      const alt = (img.getAttribute("alt") || "").trim();
      const cls = typeof img.className === "string" ? img.className : "";
      const emo = /emoticon|emoji/i.test(cls) || (alt.charAt(0) === "[" && alt.length <= 12);
      if (emo && alt) img.parentNode.replaceChild(document.createTextNode(alt), img);
      else img.remove();
    });
    box.querySelectorAll("video,source,canvas,svg,iframe,button,audio").forEach((n) => n.remove());

    /* 站内「展开全文 / 收起」这类操作字是界面，不属于正文。
       真机上它常是 <a><span>展开全文<i/></span></a>——只看叶子节点是认不出来的
       （每个叶子都带着子元素），所以这里对每个元素整体取"去装饰后的短标签"。 */
    box.querySelectorAll("a,span,div,em,i,b,button,[action-type]").forEach((n) => {
      if (isUiLabel(expandLabelOf(n))) n.remove();
    });
    return box;
  }

  /* 只收文字：<br> 与块级边界算换行。 */
  function textOfTree(root) {
    const out = [];
    const walk = (n) => {
      Array.prototype.slice.call(n.childNodes).forEach((c) => {
        if (c.nodeType === 3) {
          out.push(String(c.nodeValue == null ? "" : c.nodeValue));
          return;
        }
        if (c.nodeType !== 1) return;
        if (c.nodeName === "BR") {
          out.push("\n");
          return;
        }
        if (PARA_BLOCK.test(c.nodeName)) {
          out.push("\n");
          walk(c);
          out.push("\n");
          return;
        }
        walk(c);
      });
    };
    walk(root);
    return out.join("");
  }

  function bodyTextOf(src) {
    return textOfTree(prepBox(src.cloneNode(true)));
  }

  /* 长文接口返回的 longTextContent 是 HTML 片段，按同一套规则转成纯文字 */
  function htmlToText(html) {
    const d = document.createElement("div");
    try {
      d.innerHTML = String(html || "");
    } catch (e) {
      return "";
    }
    return textOfTree(prepBox(d));
  }

  function parasOf(raw) {
    const frag = document.createDocumentFragment();
    String(raw || "")
      .split(/\n+/)
      .forEach((line) => {
        let t = line
          .replace(/[\u200b-\u200f\ufeff]/g, "")
          .replace(/\u00a0/g, " ")
          .replace(/[ \t\r\f\v]+/g, " ")
          .trim();
        if (!t) return;
        /* 整行就是「展开全文 / 收起」＝界面字，不是正文 */
        if (UI_LABEL_SET.test(t)) return;
        /* 界面字紧贴正文时（真机常见「…没有以后了…收起」）按标点断开再剥掉；
           只认"省略号/空白 + 界面字"结尾，正文里正常的"收起"不会被误删。 */
        t = t.replace(/(?:[…⋯]|\.{3,}|\s)(?:收起|收起全文|展开全文|查看全文|显示全文)\s*$/, "").trim();
        if (!t) return;
        const p = document.createElement("p");
        p.className = "wbw-p";
        p.textContent = t;
        frag.appendChild(p);
      });
    return frag;
  }

  /* 从源页面正文节点取纯文字再切段（旧调用点仍用它） */
  function cleanClone(src) {
    return parasOf(bodyTextOf(src));
  }

  /* 纸面清壳：我们自己生成的节点里，任何既没有文字、也没有附件/图标的块级元素
     都删掉。CSS 已经把 margin 归零，但只要还留着空 <p> / 空 <div>，
     它的行高就会变成一段真实的白 —— 微博之间"间距不均"就是这么来的。
     这是渲染后的最后一道保险，比在源 DOM 里清理可靠得多。 */
  function sweepEmpty(sec) {
    if (!sec) return;
    const SEL = "p,div,span,section,li,ul,ol,h1,h2,h3,h4,h5,h6,blockquote";
    let list = [];
    try {
      list = Array.prototype.slice.call(sec.querySelectorAll(SEL));
    } catch (e) {
      return;
    }
    list.forEach((n) => {
      const cls = String((n && n.className) || "");
      if (cls.indexOf("wbw-body") >= 0 || cls.indexOf("wbw-figs") >= 0) return;
      const txt = String(n.textContent || "").replace(/[\s\u200b-\u200f\u00a0]/g, "");
      if (txt) return;
      if (n.querySelector && n.querySelector("a,img,video,hr,br")) return;
      try {
        n.remove();
      } catch (e) {}
    });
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
    /* 跨所有选择器取最长的正文节点。旧版按选择器顺序“命中即返回”，
       真机上折叠正文排在全文节点前面时，永远只拿到截断版，
       于是展开后正文看着没变化。这里改成长度优先，并跳过含展开入口的节点。 */
    let best = null;
    let bestLen = 0;
    for (let i = 0; i < S.text.length; i++) {
      try {
        card.querySelectorAll(S.text[i]).forEach((n) => {
          const len = normText(n.textContent).length;
          if (len > bestLen) {
            bestLen = len;
            best = n;
          }
        });
      } catch (e) {}
    }
    return best;
  }

  /* ---------------- 长文全文：直接问接口要 ----------------
     真机「展开全文」点了没反应的根因不在识别，而在微博的展开是 React 内部动作：
     节点随时被替换、事件还要过命中判断，脚本替它点并不可靠（1.9.8 ~ 1.9.12
     改了四轮识别规则都没治好）。
     微博自己展开时请求的是同源接口 /ajax/statuses/longtext?id={mblogid}，
     返回 data.longTextContent 就是全文。同源、带 cookie，直接拿结果，
     不碰 DOM、不点任何按钮 —— 从机制上就不存在"点了没反应"。
     点源页面只作为兜底保留。 */
  const FULL = new Map(); /* mblogid -> 全文纯文本 */
  const FULL_BUSY = new Set(); /* 正在请求的 mblogid */
  const FULL_FAIL = new Map(); /* mblogid -> 上次失败时间 */
  const FULL_CAP = 80;

  const MID_RE = [
    /\/status\/([A-Za-z0-9]{6,20})/,
    /\/detail\/([A-Za-z0-9]{6,20})/,
    /\/(?:u\/)?\d{5,20}\/([A-Za-z0-9]{6,20})(?:[?#/]|$)/,
    /[?&](?:mid|mblogid|id)=([A-Za-z0-9]{6,20})/
  ];

  /* 一条微博的 mblogid：先看自己的发布日期链接，再看 mid 属性，最后看正文链接。
     **绝不能把结果缓存在卡片节点上**：微博的虚拟列表会把同一个 <article>
     拿去装另一条微博，节点还是那个节点，里面早就换人了。旧实现开头那句
     `if (card.__wbwMid) return card.__wbwMid` 让被复用的节点永远报出上一条
     微博的 id —— 新微博的全文、昵称、去重身份全串到旧条目上，
     纸面就成了"刷不出新帖、只剩那几条来回跳"。
     缓存只按"链接 → id"记，链接一换必然重新解析。 */
  const MID_BY_HREF = new Map();

  function parseMid(src) {
    const s = String(src || "");
    if (!s) return "";
    /* 属性里直接就是 mblogid（字母数字混合） */
    if (/^[A-Za-z0-9]{6,20}$/.test(s) && !/^\d+$/.test(s)) return s;
    for (let r = 0; r < MID_RE.length; r++) {
      const m = s.match(MID_RE[r]);
      if (m && m[1]) return m[1];
    }
    return "";
  }

  function midOf(card) {
    if (!card) return "";
    let href = "";
    try {
      const d = card.querySelector('[action-type="feed_list_item_date"]');
      if (d) href = String(d.getAttribute("href") || "");
    } catch (e) {}

    if (href) {
      let hit = MID_BY_HREF.get(href);
      if (hit === undefined) {
        hit = parseMid(href);
        if (MID_BY_HREF.size > 800) MID_BY_HREF.clear();
        MID_BY_HREF.set(href, hit);
      }
      if (hit) return hit;
    }

    /* 没有日期链接（转发、超话聚合、已删）：属性和正文链接兜底。
       这条路径同样每轮重读，不能缓存到节点上。 */
    const out = [];
    try {
      ["mid", "mblogid", "omid", "data-mid"].forEach((k) => {
        const v = card.getAttribute && card.getAttribute(k);
        if (v) out.push(String(v));
      });
    } catch (e) {}
    try {
      let n = 0;
      card.querySelectorAll('a[href*="/status/"],a[href*="/detail/"]').forEach((a) => {
        if (n++ >= 8) return;
        /* 转发正文里的原微博链接要排除：拿错了 mblogid 会把别人的全文
           塞进这一条，比展开不了更糟 */
        try {
          if (a.closest('[node-type="feed_list_forwardContent"],[class*="retweet"],[class*="forward"],[class*="Forward"]'))
            return;
        } catch (e) {}
        out.push(String(a.getAttribute("href") || ""));
      });
    } catch (e) {}

    for (let i = 0; i < out.length; i++) {
      const hit = parseMid(out[i]);
      if (hit) return hit;
    }
    /* 老微博的 mblogid 就是纯数字，第二遍再收 */
    for (let i = 0; i < out.length; i++) {
      if (/^\d{10,20}$/.test(out[i])) return out[i];
    }
    return "";
  }

  function fullTextFor(card) {
    const mid = midOf(card);
    return mid ? FULL.get(mid) || "" : "";
  }

  /* 请求全文。同一个 mblogid 失败后 8 秒内不重试（手动点会 force 一次）。 */
  function fetchFullText(mid, force, done) {
    const ok = (v) => {
      try {
        if (done) done(v);
      } catch (e) {}
    };
    if (!mid || FULL_BUSY.has(mid)) return false;
    if (FULL.has(mid)) {
      ok(true);
      return false;
    }
    if (!force && Date.now() - (FULL_FAIL.get(mid) || 0) < 8000) {
      ok(false);
      return false;
    }
    if (typeof fetch !== "function") return false;
    FULL_BUSY.add(mid);
    let p = null;
    try {
      p = fetch("/ajax/statuses/longtext?id=" + encodeURIComponent(mid), {
        credentials: "include",
        headers: { accept: "application/json, text/plain, */*" }
      });
    } catch (e) {
      FULL_BUSY.delete(mid);
      FULL_FAIL.set(mid, Date.now());
      ok(false);
      return false;
    }
    if (!p || typeof p.then !== "function") {
      FULL_BUSY.delete(mid);
      ok(false);
      return false;
    }
    p.then((r) => r.text())
      .then((t) => {
        let j = null;
        try {
          j = JSON.parse(t);
        } catch (e) {}
        const data = (j && j.data) || {};
        const html = data.longTextContent || data.text || "";
        const text = html ? htmlToText(html) : "";
        if (!text || normText(text).length < 24) throw new Error("no long text");
        FULL.set(mid, text);
        if (FULL.size > FULL_CAP) {
          const k = FULL.keys().next().value;
          FULL.delete(k);
        }
        FULL_FAIL.delete(mid);
        setTimeout(render, 40);
        ok(true);
      })
      .catch(() => {
        FULL_FAIL.set(mid, Date.now());
        ok(false);
      })
      .then(() => {
        FULL_BUSY.delete(mid);
      });
    return true;
  }

  /* ---------------- 长微博：展开全文 ---------------- */
  /* 真机上「展开全文」常带箭头、省略号或图标子元素（<a><span>展开全文<i/></span></a>），
     旧的精确正则 + children.length>1 直接跳过，结果是文档里的入口点了没反应。
     这里按“去掉装饰符号后的短标签”认，并允许图标 + 文字两层子元素。 */
  const EXPAND_SET = /^(展开全文|查看全文|显示全文|点击展开|点此展开|展开更多|查看更多|展开|全文)$/;
  /* 「收起」是已展开后的界面字，绝不能当成展开控件去点（点了会把正文收回去），
     但它同样是界面字，必须从正文里清掉——1.9.x 只清了「展开」，
     结果纸条上出现「…没有以后了…收起」，和正文糊在一行里。 */
  const FOLD_SET = /^(收起|收起全文|折叠|收起全部)$/;
  const UI_LABEL_SET = /^(展开全文|查看全文|显示全文|点击展开|点此展开|展开更多|查看更多|展开|全文|收起|收起全文|折叠|收起全部)$/;

  function expandLabelOf(n) {
    const t = normText(n && n.textContent)
      .replace(/[…⋯>》»▾▼∨⌄→✓]/g, "")
      .replace(/\.+$/g, "");
    return t.length <= 12 ? t : "";
  }
  function isExpandLabel(t) {
    return !!t && EXPAND_SET.test(t);
  }
  function isUiLabel(t) {
    return !!t && UI_LABEL_SET.test(t);
  }

  /* 这条卡片现在是不是「已展开」——正文末尾挂着「收起」就是。
     已展开时不能再给「展开全文」入口，否则用户点它会把正文收回去，
     看起来就像"点了展开、内容反而没了"。 */
  function expandedNow(card) {
    if (!card) return false;
    let hit = false;
    try {
      card.querySelectorAll("a,span,div,em,i,b,[role=\"button\"]").forEach((n) => {
        if (hit) return;
        const t = expandLabelOf(n);
        if (!t || !FOLD_SET.test(t)) return;
        /* 页面上留着的 display:none 旧节点不算「已展开」 */
        try {
          if (window.getComputedStyle && window.getComputedStyle(n).display === "none") return;
        } catch (e) {}
        hit = true;
      });
    } catch (e) {}
    return hit;
  }
  /* 源页面整体是 visibility:hidden + opacity:0 + pointer-events:none。
     dispatchEvent 本身不受影响，可微博不少处理器会自己做命中判断
     （elementFromPoint / 检查元素可见性），一旦发现点在"不可交互"的元素上
     就直接 return——这就是"点了没反应"。
     这里在点击那一瞬间把该卡片的可交互性还回去：仍然 opacity:0（肉眼看不见），
     但 visibility / pointer-events 恢复，同时让我们的文档层暂时不接收指针。
     320ms 后原样收回。 */
  function withTouchable(card, fn) {
    const shell = document.getElementById("wbw-shell");
    let root = card;
    try {
      root = (card && card.closest && card.closest("[data-wbw-src]")) || card;
    } catch (e) {}
    try {
      if (root && root.classList) root.classList.add("wbw-touch");
    } catch (e) {}
    try {
      if (shell) shell.classList.add("wbw-pass");
    } catch (e) {}
    let out = null;
    try {
      out = fn();
    } catch (e) {}
    setTimeout(() => {
      try {
        if (root && root.classList) root.classList.remove("wbw-touch");
      } catch (e) {}
      try {
        if (shell) shell.classList.remove("wbw-pass");
      } catch (e) {}
    }, 320);
    return out;
  }

  /* 真机点击：微博不少控件的监听挂在 mousedown / pointerdown 上，
     也有依赖事件坐标做命中的。单纯 element.click() 只有 click 一步，
     经常"看着点到了，页面没动"。这里按真人手势补全事件序列。 */
  function fireClick(n) {
    if (!n || n.nodeType !== 1) return false;
    let r = { left: 0, top: 0, width: 0, height: 0 };
    try {
      r = n.getBoundingClientRect();
    } catch (e) {}
    const cx = Math.round((r.left || 0) + (r.width || 0) / 2);
    const cy = Math.round((r.top || 0) + (r.height || 0) / 2);
    const base = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: cx,
      clientY: cy,
      screenX: cx,
      screenY: cy,
      button: 0,
      buttons: 1
    };
    let ok = false;
    try {
      n.dispatchEvent(new MouseEvent("mousedown", base));
      n.dispatchEvent(new MouseEvent("mouseup", base));
      n.dispatchEvent(new MouseEvent("click", base));
      ok = true;
    } catch (e) {}
    if (!ok) {
      try {
        n.click();
        ok = true;
      } catch (e) {}
    }
    return ok;
  }

  function expandTargets(card) {
    const all = [];
    try {
      card.querySelectorAll('a,span,div,em,i,b,button,[role="button"],[action-type]').forEach((n) => {
        if (!isExpandLabel(expandLabelOf(n))) return;
        /* 展开控件本身绝不会是关注按钮；真点之前再过一遍硬特征 */
        if (typeof hardFollowControl === "function" && hardFollowControl(n)) return;
        /* 真机有的"展开全文"是正文页的链接（href=/status/xxx），点了会跳走。
           只有 JS 语义的入口才点。 */
        const href = String(n.getAttribute("href") || "").trim();
        if (href && href.charAt(0) !== "#" && !/^javascript:/i.test(href)) return;
        all.push(n);
      });
    } catch (e) {}
    /* 父节点和子节点常同时命中（<a><span>展开全文</span></a>），
       只点最内层，避免一次点击冒泡触发两次、点了又收回去 */
    return all.filter((n) => !all.some((m) => m !== n && n.contains(m)));
  }

  function expandNodeOf(card) {
    const list = expandTargets(card);
    if (!list.length) return null;
    /* 带 expand/full 特征的优先，否则取 DOM 里最靠后的（正文末尾那个） */
    let best = list[list.length - 1];
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const sig =
        String(n.className || "") +
        " " + String(n.getAttribute("action-type") || "") +
        " " + String(n.getAttribute("node-type") || "");
      if (/expand|full|fold|unfold|more/i.test(sig)) {
        best = n;
        break;
      }
    }
    return best;
  }

  /* 明确表示“正文被折叠”的字样。只有这类才值得替用户自动点一下；
     光写“全文”“展开”的可能是别的功能，留着入口让用户自己点。 */
  const HARD_EXPAND = /^(展开全文|查看全文|显示全文|点击展开|点此展开)$/;

  /* 正文是不是真的被截断了。
     关键：必须按"抽出来的正文"判断，不能按 textContent 判断——
     真机正文节点末尾常跟着一个 <a>展开全文…</a>，textContent 结尾
     变成"展开全文"，永远不可能以省略号结尾，于是入口一直不出现，
     用户看到的就是"展开全文点不了"。 */
  function bodyTailTruncated(card) {
    if (fullTextFor(card) || expandedNow(card)) return false;
    const n = textNodeOf(card);
    if (!n) return false;
    const t = String(bodyTextOf(n) || "").trim();
    if (!t) return false;
    return /(…|⋯|\.{3,})\s*$/.test(t.slice(-30));
  }

  /* 自动替用户点一次“展开全文”（源页面只是隐去，仍可点击）。
     点完微博会把正文补长，下一轮 render 通过长度差看出来并就地替换。 */
  /* 自动补全文：只问接口，绝不替用户点源页面。
     以前这里是"接口失败就替用户点一下展开按钮"——结果用户根本没点，
     源页面被脚本点开了，正文末尾冒出「收起」，而纸面正文又没跟着变，
     看着就像"没点展开却出现了收起"。现在自动路径只走接口；
     点源页面只保留在用户亲手点「展开全文」时作为兜底。 */
  function maybeExpand(card) {
    if (fullTextFor(card) || expandedNow(card)) return false;
    const mid0 = midOf(card);
    if (mid0 && (expandNodeOf(card) || bodyTailTruncated(card))) return fetchFullText(mid0);
    return false;
  }

  /* 文档里的「展开全文」：自动点不掉时留给用户自己点。
     只要卡片上还挂着展开入口就给入口——不再拿"结尾是不是省略号"当门槛，
     门槛太严的结果就是该给的时候不给，用户根本无处可点。
     点了没变化也会明确回一句「已显示全部内容」，不会静默无反应。 */
  function syncMore(sec, card) {
    let old = sec.querySelector(".wbw-more");
    /* 已经拿到全文、源页面已经展开（正文末尾挂着「收起」）、或这篇本来就没截断，
       都不该再有入口。以前少了「已展开」这条，用户点过一次后入口还在，
       再点就是把正文收回去。 */
    const need =
      !fullTextFor(card) &&
      !expandedNow(card) &&
      !card.__wbwExpOk &&
      (!!expandNodeOf(card) || bodyTailTruncated(card));
    if (!need) {
      if (old) old.remove();
      return;
    }
    if (old) return;
    old = null;
    const link = el("a", "wbw-more", "［展开全文］");
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      card.__wbwExpN = 0;
      card.__wbwExpAt = 0;
      card.__wbwExpOk = 0;
      card.__wbwExpBase = null;
      const node0 = textNodeOf(card);
      const before = normText(node0 ? node0.textContent : "").length;
      link.textContent = "［展开中…］";
      let settled = false;
      /* 收尾统一走这里：拿到全文 / 正文变长 / 源页面已展开 → 撤入口；
         三者都不成立才提示重试，绝不假装"已显示全部内容"。 */
      const settle = (final) => {
        if (settled) return;
        const m = sec.querySelector(".wbw-more");
        if (!m) {
          settled = true;
          return;
        }
        if (fullTextFor(card)) {
          settled = true;
          m.remove();
          return;
        }
        if (expandedNow(card)) {
          /* 源页面已展开：接口没给全文也能直接从展开后的正文重排这一条 */
          adoptLatest(sec, card);
          settled = true;
          m.remove();
          return;
        }
        const n2 = textNodeOf(card);
        const after = normText(n2 ? n2.textContent : "").length;
        if (after > before + 20) {
          adoptLatest(sec, card);
          settled = true;
          m.remove();
          return;
        }
        if (!final) return; /* 还没定局：继续显示「展开中…」，等下一次判定 */
        if (bodyTailTruncated(card)) {
          m.textContent = "［没取到全文，点此重试］";
          return;
        }
        m.textContent = "［已显示全部内容］";
        m.classList.add("done");
        card.__wbwExpOk = 1;
        settled = true;
      };
      /* 主路径：同源接口直接取全文，不点页面。接口一回来就给结果。 */
      const mid = midOf(card);
      if (mid) fetchFullText(mid, true, settle);
      /* 兜底：仍替源页面点一次（事件可能挂在父/子任一层） */
      const targets = expandTargets(card);
      if (targets.length) withTouchable(card, () => targets.forEach((n) => fireClick(n)));
      [250, 700, 1400, 2400].forEach((ms) => setTimeout(render, ms));
      setTimeout(() => settle(false), 900);
      setTimeout(() => settle(true), 3600);
    });
    sec.appendChild(link);
  }

  /* ---------------- 昵称 / UID：以接口为准 ----------------
     真机作者节点每年换一次 class，靠 DOM 猜昵称总会有漏网的（徽章、
     等级、置顶标签、默认昵称「用户+数字」都会被当成人名写进题注）。
     微博自己的 /ajax/statuses/show?id={mblogid} 返回的 user.screen_name
     和 user.idstr 才是权威值。拿不到就退回 DOM 结果，不影响显示。 */
  const META = new Map(); /* mblogid -> { name, uid } */
  const META_BUSY = new Set();
  const META_FAIL = new Map();
  const META_CAP = 200;
  const META_Q = [];
  let metaTimer = 0;

  function queueMeta(mid) {
    if (!mid || META.has(mid) || META_BUSY.has(mid)) return;
    if (Date.now() - (META_FAIL.get(mid) || 0) < 60000) return;
    if (META_Q.indexOf(mid) >= 0) return;
    META_Q.push(mid);
    pumpMeta();
  }

  /* 一条一条来，别在首屏同时打几十个请求出去 */
  function pumpMeta() {
    if (metaTimer) return;
    const step = () => {
      metaTimer = 0;
      const mid = META_Q.shift();
      if (!mid) return;
      requestMeta(mid);
      if (META_Q.length) metaTimer = setTimeout(step, 90);
    };
    metaTimer = setTimeout(step, 40);
  }

  function requestMeta(mid) {
    if (typeof fetch !== "function") return;
    META_BUSY.add(mid);
    let p = null;
    try {
      p = fetch("/ajax/statuses/show?id=" + encodeURIComponent(mid), {
        credentials: "include",
        headers: { accept: "application/json, text/plain, */*" }
      });
    } catch (e) {
      META_BUSY.delete(mid);
      META_FAIL.set(mid, Date.now());
      return;
    }
    if (!p || typeof p.then !== "function") {
      META_BUSY.delete(mid);
      return;
    }
    p.then((r) => r.text())
      .then((t) => {
        let j = null;
        try {
          j = JSON.parse(t);
        } catch (e) {}
        const d = (j && j.data) || {};
        const u = d.user || {};
        const name = String(u.screen_name || "").trim();
        const uid = String(u.idstr || u.id || "").trim();
        if (!name && !uid) throw new Error("no meta");
        META.set(mid, { name, uid });
        if (META.size > META_CAP) {
          const k = META.keys().next().value;
          META.delete(k);
        }
        META_FAIL.delete(mid);
        setTimeout(patchHeads, 30);
      })
      .catch(() => {
        META_FAIL.set(mid, Date.now());
      })
      .then(() => {
        META_BUSY.delete(mid);
      });
  }

  /* 昵称后到时就地改题注，不重排整条，也不产生重复条目 */
  function patchHeads() {
    const arrs = [];
    try {
      secBuckets.forEach((a) => arrs.push(a));
    } catch (e) {
      return;
    }
    arrs.forEach((arr) => {
      arr.forEach((sec) => {
        if (!sec || !sec.isConnected) return;
        const card = sec.__wbwCard;
        if (!card) return;
        const head = sec.querySelector(".wbw-head");
        const at = head ? head.querySelector(".wbw-at") : null;
        if (!at) return;
        const who = nameFor(card);
        if (!who.name) return;
        const want = "@" + who.name;
        if (String(at.textContent || "") !== want) at.textContent = want;
        const dup = !!(who.uid && who.name.indexOf(who.uid) >= 0);
        let u = head.querySelector(".wbw-uid");
        if (who.uid && !dup) {
          if (!u) {
            u = el("span", "wbw-uid", "UID " + who.uid);
            if (at.nextSibling) head.insertBefore(u, at.nextSibling);
            else head.appendChild(u);
          } else if (String(u.textContent || "") !== "UID " + who.uid) {
            u.textContent = "UID " + who.uid;
          }
        } else if (u) {
          u.remove();
        }
      });
    });
  }

  /* ---------------- 作者名 / 用户 id ----------------
     真机新版把作者节点换成了 CSS-Modules 的 hash class（_name_xxx 这种），
     旧的 [class*="head-info_name"] 一个都匹配不到，题注于是退化成「@数字」。
     所以昵称按可靠性分四路找：nick-name 属性 → 头像 alt → 主页链接文字 → 旧选择器。 */
  const BAD_NAME = /^(关注|已关注|关注\+|微博|查看更多|更多|收起|展开|置顶|广告|热门|超话|首页|消息|搜索)$/;
  /* 图片的 alt 里除了昵称，还有徽章/表情码（[博]、[微笑]、[置顶] 这类方括号短码），
     它们不是人名。以前优先取 alt，就会把「[博]」当成昵称写进题注。 */
  const CODE_NAME = /^\[[^\[\]]{1,10}\]$/;

  function authorOf(card) {
    if (!card) return "";
    const clean = (t) => String(t == null ? "" : t).replace(/\s+/g, " ").trim();
    const ok = (v) =>
      v &&
      v.length <= 24 &&
      !BAD_NAME.test(v) &&
      !CODE_NAME.test(v) &&
      v.indexOf("[") < 0 &&
      v.indexOf("]") < 0 &&
      !/^\d+$/.test(v);

    /* ① 节点自带的 nick-name（头像链接、昵称链接都爱带） */
    let list = [];
    try {
      list = card.querySelectorAll("[nick-name]");
    } catch (e) {}
    for (let i = 0; i < list.length; i++) {
      const v = clean(list[i].getAttribute("nick-name"));
      if (ok(v)) return v.slice(0, 24);
    }

    /* ①b 昵称链接的 title / aria-label（新版节点常把真名只放在 title 上） */
    try {
      list = card.querySelectorAll('a[title][href*="/u/"],a[title][usercard],a[aria-label][href*="/u/"]');
    } catch (e) {}
    for (let i = 0; i < list.length; i++) {
      const v = clean(list[i].getAttribute("title")) || clean(list[i].getAttribute("aria-label"));
      if (ok(v)) return v.slice(0, 24);
    }

    /* ② 头像 img 的 alt 通常就是昵称 */
    try {
      list = card.querySelectorAll('img[alt][class*="photo"],img[alt][class*="avatar"],img[alt]');
    } catch (e) {}
    for (let i = 0; i < list.length; i++) {
      const v = clean(list[i].getAttribute("alt"));
      if (ok(v)) return v.slice(0, 24);
    }

    /* ③ 作者主页链接的文字 */
    try {
      list = card.querySelectorAll('a[href*="/u/"],a[href*="/profile/"],a[usercard]');
    } catch (e) {}
    for (let i = 0; i < list.length; i++) {
      const v = clean(list[i].textContent);
      if (ok(v)) return v.slice(0, 24);
    }

    /* ④ 旧选择器兜底 */
    const a = q(card, S.author);
    if (a) {
      const v = clean(a.getAttribute("nick-name")) || clean(a.textContent);
      if (v && !BAD_NAME.test(v)) return v.slice(0, 24);
    }
    return "";
  }

  /* 用户 id：只认明确的 uid 来源，绝不从卡片里随便抓一串数字——
     旧实现会把分组 gid（如 110006875665278）当成 uid 显示出来。 */
  function uidOf(card) {
    const cands = [];
    try {
      card.querySelectorAll("a[usercard],[uid],[nick-name],a[href*='/u/'],a[href*='/profile/']").forEach((n) => {
        ["usercard", "uid"].forEach((a) => {
          const v = String(n.getAttribute(a) || "");
          if (v) cands.push(v);
        });
        const href = String(n.getAttribute("href") || "");
        const m = href.match(/\/(?:u|profile)\/(\d{5,12})(?:[?#/]|$)/);
        if (m) cands.push(m[1]);
      });
    } catch (e) {}
    for (let i = 0; i < cands.length; i++) {
      const m = cands[i].match(/(?:^|id=)(\d{5,12})(?!\d)/);
      if (m) return m[1];
    }
    return "";
  }

  /* 一条微博的指纹：作者 + 正文前 60 字做桶键，正文整体做同一篇的判据。
     只比归一化后的长度和内容，不比原文格式，"折叠 → 展开"仍认得出是同一条。 */
  /* ---------------- 昵称兜底：按 uid 查主页 ----------------
     有些卡片拿不到 mblogid（超话聚合、被删、权限受限），
     /ajax/statuses/show 就无从下手，题注只能退化成「用户 + 数字」。
     但卡片上一般还留着作者主页链接（usercard / /u/xxxx），
     拿这个 uid 问 /ajax/profile/info 一样能取到 screen_name。
     另外接口偶尔返回的就是微博给新号自动生成的默认名「用户123456」——
     这时若 DOM 里有真昵称，以真昵称为准，别把默认名当人名写上去。 */
  const DEFAULT_NAME = /^(?:用户|微博用户|新用户|Weibo用户|微博會員|微博会员)\d{5,}$/;
  const UNAME = new Map(); /* uid -> screen_name */
  const UNAME_BUSY = new Set();
  const UNAME_FAIL = new Map();
  const UNAME_CAP = 300;
  const UNAME_Q = [];
  let unameTimer = 0;

  /* 不是人名：默认名「用户+数字」，或干脆就是一串数字 */
  function isDefaultName(n) {
    const v = String(n || "").trim();
    if (!v) return false;
    return DEFAULT_NAME.test(v) || /^\d{5,}$/.test(v);
  }

  function queueName(uid) {
    if (!uid || UNAME.has(uid) || UNAME_BUSY.has(uid)) return;
    if (Date.now() - (UNAME_FAIL.get(uid) || 0) < 120000) return;
    if (UNAME_Q.indexOf(uid) >= 0) return;
    UNAME_Q.push(uid);
    pumpName();
  }

  function pumpName() {
    if (unameTimer) return;
    const step = () => {
      unameTimer = 0;
      const uid = UNAME_Q.shift();
      if (!uid) return;
      requestName(uid);
      if (UNAME_Q.length) unameTimer = setTimeout(step, 110);
    };
    unameTimer = setTimeout(step, 60);
  }

  function requestName(uid) {
    if (typeof fetch !== "function") return;
    UNAME_BUSY.add(uid);
    const urls = [
      "/ajax/profile/info?uid=" + encodeURIComponent(uid),
      "/ajax/profile/detail?uid=" + encodeURIComponent(uid)
    ];
    const pick = (i) => {
      if (i >= urls.length) {
        UNAME_FAIL.set(uid, Date.now());
        UNAME_BUSY.delete(uid);
        return;
      }
      let pr = null;
      try {
        pr = fetch(urls[i], {
          credentials: "include",
          headers: { accept: "application/json, text/plain, */*" }
        });
      } catch (e) {
        pick(i + 1);
        return;
      }
      if (!pr || typeof pr.then !== "function") {
        pick(i + 1);
        return;
      }
      pr.then((r) => r.text())
        .then((t) => {
          let j = null;
          try {
            j = JSON.parse(t);
          } catch (e) {}
          const d = (j && j.data) || {};
          const u = d.user || {};
          const name = String(u.screen_name || "").trim();
          if (!name || isDefaultName(name)) throw new Error("no name");
          UNAME.set(uid, name);
          if (UNAME.size > UNAME_CAP) UNAME.delete(UNAME.keys().next().value);
          UNAME_FAIL.delete(uid);
          UNAME_BUSY.delete(uid);
          setTimeout(patchHeads, 30);
        })
        .catch(() => {
          UNAME_BUSY.delete(uid);
          pick(i + 1);
        });
    };
    pick(0);
  }

  /* 一条卡片的昵称：接口名 → 按 uid 查到的名 → DOM 抓的名字。
     「用户+数字」和纯数字只当占位，排在其他来源之后。 */
  function nameFor(card) {
    const mid = midOf(card) || "";
    const m = mid ? META.get(mid) : null;
    const dom = authorOf(card);
    const uid = (m && m.uid) || uidOf(card) || "";
    const byUid = uid ? UNAME.get(uid) || "" : "";
    const cands = [m && m.name, byUid, dom];
    let name = "";
    for (let i = 0; i < cands.length; i++) {
      const v = String(cands[i] || "").trim();
      if (v && !isDefaultName(v)) {
        name = v;
        break;
      }
    }
    if (!name) {
      for (let i = 0; i < cands.length; i++) {
        const v = String(cands[i] || "").trim();
        /* 纯数字（把 UID 当名字）连占位都不用，交给题注的「用户 + UID」 */
        if (v && !/^\d{5,}$/.test(v)) {
          name = v;
          break;
        }
      }
    }
    if (uid && (!name || isDefaultName(name))) queueName(uid);
    return { name: name.slice(0, 24), uid: uid, mid: mid };
  }

  function fingerprint(card) {
    const bodyEl = textNodeOf(card);
    /* 已经拿到接口全文就用全文：指纹也跟着变长，render 才能认出"这篇补全了" */
    const full = fullTextFor(card);
    const norm = normText(full || (bodyEl ? bodyEl.textContent : ""));
    if (!norm) return null;

    /* 昵称/UID：接口名 → 按 uid 查到的名 → DOM；缺了就排队补。
       分桶 key 只用 mblogid / 正文，不掺昵称，接口晚到不会把一条排两遍。 */
    const who = nameFor(card);
    const author = who.name;

    const tEl = q(card, S.time);
    /* 「12-09 11:05 来自 微博网页版」只取前半段：来源里的品牌名
       不能留在纸面上，否则整篇 Word 里会冒出「微博」两个字。 */
    let time = tEl ? (tEl.textContent || "").trim() : "";
    time = time.split(/来自|from/i)[0].replace(/\s+/g, " ").trim().slice(0, 24);

    const uid = who.uid;
    /* 身份不掺作者：同一条微博的两份 DOM 里昵称可能只有一份抓得到，
       掺进去就会分进两个桶、永远比不到一起（纸面重复的隐蔽来源）。 */
    const fp = {
      key: "",
      mid: who.mid,
      norm,
      len: norm.length,
      full,
      author,
      uid,
      time,
      bodyEl
    };
    fp.key = identOf(fp);
    return fp;
  }

  /* 就地更新：展开全文之后正文变长，只换正文和附件，卡片顺序不动 */
  function refreshSection(sec, card, fp) {
    const body = sec.querySelector(".wbw-body");
    if (!body) return false;
    const oldLen = sec.__wbwLen || 0;

    const full = fp.full || fullTextFor(card);
    const frag = full ? parasOf(full) : fp.bodyEl ? cleanClone(fp.bodyEl) : document.createDocumentFragment();
    body.innerHTML = "";
    while (frag.firstChild) body.appendChild(frag.firstChild);

    state.figs -= sec.__wbwFigs || 0;
    const oldFigs = sec.querySelector(".wbw-figs");
    if (oldFigs) oldFigs.remove();
    const before = state.figs;
    const figs = buildFigs(card);
    if (figs) sec.insertBefore(figs, body.nextSibling);
    sec.__wbwFigs = state.figs - before;

    sweepEmpty(sec);

    const nowLen = normText(sec.textContent).length;
    state.words += nowLen - oldLen;
    sec.__wbwLen = nowLen;
    /* 正文长度单独记一份：判断"内容有没有变长"必须比正文，
       拿整段（含题注、注脚）去比，正文永远显得比它短，就永远不刷新 */
    sec.__wbwBodyLen = fp.len;
    sec.__wbwNorm = fp.norm;

    /* uid 有时比正文晚一轮才出现，补到题注里，不重排整条 */
    const head = sec.querySelector(".wbw-head");
    const atNow = head ? head.querySelector(".wbw-at") : null;
    const atTxt = atNow ? String(atNow.textContent || "") : "";
    const uidDup = !!(fp.uid && atTxt.indexOf(fp.uid) >= 0);
    if (head && fp.uid && !uidDup && !head.querySelector(".wbw-uid")) {
      const u = el("span", "wbw-uid", "UID " + fp.uid);
      const at = head.querySelector(".wbw-at");
      if (at && at.nextSibling) head.insertBefore(u, at.nextSibling);
      else if (at) head.appendChild(u);
      else head.insertBefore(u, head.firstChild);
    }

    /* 点赞入口随卡片内容一起刷新（按钮可能晚一轮才出现、已赞状态也可能变） */
    return true;
  }

  /* 用户点了「展开全文」、源页面确实展开了（出现「收起」）时，
     接口可能没给全文（有的长文走的是另一套接口），
     这时直接从展开后的正文重新抽一次，就地换掉这一条。 */
  function adoptLatest(sec, card) {
    try {
      const fp = fingerprint(card);
      if (!fp) return false;
      if (fp.len > (sec.__wbwBodyLen || 0) + 2) return refreshSection(sec, card, fp);
    } catch (e) {}
    return false;
  }

  function buildSection(card, fp) {
    /* 连作者、UID、时间都抓不到的卡片是骨架屏碎片（常见于骨架占位、
       转发的图片容器）：排出来就是一条只有「附件：」和一片空白的条目，
       既重复又让纸面出现莫名其妙的空档，直接跳过。 */
    if (!fp.author && !fp.uid && !fp.time) return null;

    const sec = el("div", "wbw-sec");

    if (fp.author || fp.time || fp.uid) {
      const head = el("div", "wbw-head");
      /* 题注：优先真昵称。真抓不到昵称时只留一个「用户 + 数字」，
         不再出现「@5924114248  UID 5924114248」这种同一串数字写两遍。 */
      const name = fp.author || (fp.uid ? "用户" + fp.uid : "未署名");
      head.appendChild(el("span", "wbw-at", "@" + name));
      /* 昵称本身已经是「用户 + 数字」（微博给新账号自动生成的默认昵称）时，
         再单独标一遍 UID 就是同一个数字写两次，题注会显得像乱码。 */
      const uidRepeated = !!(fp.author && fp.uid && name.indexOf(fp.uid) >= 0);
      if (fp.uid && fp.author && !uidRepeated) head.appendChild(el("span", "wbw-uid", "UID " + fp.uid));
      if (fp.time) head.appendChild(el("span", "wbw-time", fp.time));
      sec.appendChild(head);
    }

    const body = el("div", "wbw-body");
    const frag = fp.full ? parasOf(fp.full) : fp.bodyEl ? cleanClone(fp.bodyEl) : null;
    if (frag) {
      while (frag.firstChild) body.appendChild(frag.firstChild);
    }
    const hasText = (body.textContent || "").trim().length > 0;

    const before = state.figs;
    const figs = buildFigs(card);
    sec.__wbwFigs = state.figs - before;
    if (!hasText && !figs) return null; /* 骨架屏/还没渲染出内容，下一轮再试 */
    sec.appendChild(body);

    if (figs) sec.appendChild(figs);

    sweepEmpty(sec);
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
        if (!anyNew && before >= prev.size) {
          cards = []; /* 整批没换：旧内容不采 */
        } else {
          /* 内容确实换了（新节点/正文变了）：确认这次切组成功，高亮就此锁定 */
          state.switchOk = true;
          state.prevCards = null;
          state.swapAt = 0;
        }
      } else {
        /* 快照窗口过完仍未确认，交由 syncFeedActive 按 switchOk 决定是否回滚 */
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
  /* 纸面最后一道保险：不管前面分桶因为什么原因漏判（节点被复用、id 晚到、
     桶被清过、整批重排），这里按顺序把同一条微博只留一份。
     位置保留最早那一份，内容保留最长的那一份（接口全文优先）。 */
  function dedupeFlow() {
    const flow = state.flow;
    if (!flow) return 0;
    const list = Array.prototype.slice.call(flow.querySelectorAll(".wbw-sec"));
    if (list.length < 2) {
      SEC_INDEX.length = 0;
      list.forEach((s) => SEC_INDEX.push(s));
      return 0;
    }
    const byMid = new Map();
    /* 正文前 8 字 → 候选。真实的重复几乎都在开头这一段就一致，
       用索引把 O(n²) 的全表比对降成"每轮只查同前缀的一小撮"；
       双方 mblogid 不同一律跳过，绝不因为正文像就把两条并成一条。 */
    const byHead = new Map();
    const kept = [];
    let removed = 0;
    const headOf = (c) => String(c || "").slice(0, 8);
    list.forEach((sec) => {
      const mid = sec.__wbwMid || "";
      const c = canonical(sec.__wbwNorm || "");
      let twin = mid ? byMid.get(mid) : null;
      if (!twin) {
        const cand = byHead.get(headOf(c)) || [];
        for (let i = 0; i < cand.length; i++) {
          if (mid && cand[i].mid && cand[i].mid !== mid) continue;
          if (sameCanon(cand[i].c, c)) {
            twin = cand[i].sec;
            break;
          }
        }
      }
      if (!twin) {
        const rec = { sec: sec, mid: mid, c: c };
        kept.push(sec);
        if (mid) byMid.set(mid, sec);
        const h = headOf(c);
        const g = byHead.get(h);
        if (g) g.push(rec);
        else byHead.set(h, [rec]);
        return;
      }
      /* 同一条：只留最早那一份，内容取更长的，位置不动 */
      if ((sec.__wbwBodyLen || 0) > (twin.__wbwBodyLen || 0) + 4) {
        const srcBody = sec.querySelector(".wbw-body");
        const dstBody = twin.querySelector(".wbw-body");
        if (srcBody && dstBody) dstBody.innerHTML = srcBody.innerHTML;
        const srcFigs = sec.querySelector(".wbw-figs");
        const oldFigs = twin.querySelector(".wbw-figs");
        if (oldFigs) oldFigs.remove();
        if (srcFigs) {
          const body = twin.querySelector(".wbw-body");
          twin.insertBefore(srcFigs, body ? body.nextSibling : null);
        }
        const srcMore = sec.querySelector(".wbw-more");
        if (srcMore && !twin.querySelector(".wbw-more")) twin.appendChild(srcMore);
        twin.__wbwNorm = sec.__wbwNorm || twin.__wbwNorm;
        twin.__wbwBodyLen = sec.__wbwBodyLen || twin.__wbwBodyLen;
        twin.__wbwCard = sec.__wbwCard || twin.__wbwCard;
        if (mid) {
          twin.__wbwMid = mid;
          byMid.set(mid, twin);
        }
      }
      try {
        sec.remove();
      } catch (e) {}
      removed++;
    });
    SEC_INDEX.length = 0;
    kept.forEach((s) => SEC_INDEX.push(s));
    if (!removed) return 0;
    state.dups += removed;
    /* 删的是整条，增量减法会算错，这里重算计数与字数 */
    state.count = kept.length;
    state.words = 0;
    state.figs = 0;
    kept.forEach((s) => {
      s.__wbwLen = normText(s.textContent).length;
      state.words += s.__wbwLen;
    });
    state.figs = flow.querySelectorAll(".wbw-fig").length;
    updateWordCount();
    return removed;
  }

  /* ---------------- 新条目落位 ----------------
     旧实现不管三七二十一 appendChild 到最后：源站把某条顶到最前面，
     纸上却排到末尾；虚拟列表回收节点后又"重新出现"的条目也一律甩到底部 ——
     用户看到的就是"几条信息反复乱跳"。

     两条规矩：
       ① 文档没在滚动（停在顶部）→ 按源站顺序插到该在的位置，刷新出来的新帖就在最上面；
       ② 已经往下读了 → 绝不往阅读位置上方插东西，一律续在文末。
          文档只向下长，看到一半的内容不会突然被顶下去。 */
  function placeSection(sec, card, cards) {
    const flow = state.flow;
    if (!flow) return;
    const doc = document.getElementById("wbw-doc");
    const atTop = !doc || doc.scrollTop <= 64;
    if (!atTop) {
      flow.appendChild(sec);
      return;
    }
    const mine = cards.indexOf(card);
    let before = null;
    const kids = flow.children;
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (!n.classList || !n.classList.contains("wbw-sec")) continue;
      const oc = n.__wbwCard;
      const oi = oc ? cards.indexOf(oc) : -1;
      /* 来源已经不在当前窗口里 = 再往下都是早先攒下的旧内容，
         新条目不该插到它们中间 */
      if (oi < 0) break;
      if (mine >= 0 && oi > mine) {
        before = n;
        break;
      }
    }
    if (before) flow.insertBefore(sec, before);
    else flow.appendChild(sec);
  }

  /* 纸面清空必须连"这一轮排过谁"的标记一起作废。
     旧实现只清 DOM 不换 epoch：卡片上 __wbwSec === epoch 还在，
     源站一恢复，所有卡片都判定"这轮已处理"直接 return ——
     纸面永远空白，只有整页刷新才有内容。 */
  function resetFlow() {
    if (state.flow) state.flow.innerHTML = "";
    state.cards = [];
    state.count = 0;
    state.words = 0;
    state.figs = 0;
    state.dups = 0;
    state.epoch++;
    secBuckets.clear();
    SEC_INDEX.length = 0;
  }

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
      /* 纸上已经有内容，这一轮只是源站短暂没给卡（虚拟列表换批、渲染空档）：
         保持原样等下一轮，绝不把整份文档清掉再"正在加载…"。
         用户看到文档整个消失再长回来，就是"反复乱跳"的另一半。 */
      if (state.count > 0 && flow.querySelector(".wbw-sec")) {
        updateWordCount();
        return;
      }
      if (switching) {
        resetFlow();
        renderPending("正在加载…");
      } else if (!flow.querySelector(".wbw-empty")) {
        resetFlow();
        renderEmpty(flow);
      }
      updateWordCount();
      return;
    }

    cards.forEach((card) => {
      /* 折叠的长微博：先替用户点掉源页面的“展开全文”，
         点完正文会补长，下面靠长度差认出来并就地替换 */
      maybeExpand(card);
      /* 昵称/UID 以接口为准，排队去问（有限并发，失败就退回 DOM 结果） */
      queueMeta(midOf(card));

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
      /* 微博的虚拟列表会复用同一个 DOM 节点装别的微博。旧实现只在 id 对不上时
         解除认领，可两条没 id 的微博（转发、超话、已删）永远对不上 —— 旧 section
         就被永久绑在这个节点上，节点换了内容纸面还在原地，新微博一条也排不出来。
         现在按"是不是同一篇"判：id 不同、或正文根本不是同一篇（前缀/85% 都不成立）
         = 节点被回收过。旧条目解绑留档（正文是抄在纸上的，不跟着节点走），
         新内容必须重新排。 */
      if (owner) {
        const midClash = !!(owner.__wbwMid && fp.mid && owner.__wbwMid !== fp.mid);
        const bodyClash = !midClash && !samePost(owner.__wbwNorm || "", fp.norm);
        if (midClash || bodyClash) {
          owner.__wbwCard = null;
          owner.__wbwSig = "";
          owner = null;
          card.__wbwSec = -1;
          card.__wbwSig = "";
        }
      }
      if (owner) {
        /* 同一张卡片：内容可能刚被补长，就地更新正文，不重复插入 */
        if (fp.len > (owner.__wbwBodyLen || 0) + 4) refreshSection(owner, card, fp);
        owner.__wbwSig = fp.key;
        if (fp.mid) owner.__wbwMid = fp.mid;
        fileSection(owner, fp.key);
        card.__wbwSec = state.epoch;
        card.__wbwSig = fp.key;
        syncMore(owner, card);
        return;
      }
      /* 「这个节点这一轮已经处理过」不能只按轮次记。
         节点被虚拟列表拿去装另一条微博后，轮次没变、内容全变了；
         只比 epoch 就会直接 return —— 用户看到的"刷不出新帖"就是这么来的。
         必须连身份一起比：同一轮、同一个身份，才真的是重复劳动。 */
      if (card.__wbwSec === state.epoch && card.__wbwSig === fp.key) return;

      /* 先查桶，再顺序扫全部已排 section：这轮才拿到 mblogid/接口全文时
         桶的 key 会变，只查桶会把同一条当成新内容再排一遍。 */
      let dup = null;
      const arr = secBuckets.get(fp.key) || [];
      for (let i = 0; i < arr.length; i++) {
        if (!arr[i].isConnected) continue;
        if (samePost(arr[i].__wbwNorm || "", fp.norm)) {
          dup = arr[i];
          break;
        }
      }
      if (!dup) dup = scanSamePost(fp);
      if (dup) {
        /* 同一内容来自另一个 DOM 节点：纸面上已经在的那一篇说了算。
           若这一份被展开得更长，就让它接管正文，否则直接跳过。 */
        if (fp.len > (dup.__wbwBodyLen || 0) + 4) {
          dup.__wbwCard = card;
          refreshSection(dup, card, fp);
          dup.__wbwNorm = fp.norm;
          dup.__wbwBodyLen = fp.len;
          syncMore(dup, card);
        }
        if (fp.mid) dup.__wbwMid = fp.mid;
        fileSection(dup, fp.key);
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
      sec.__wbwMid = fp.mid || "";
      card.__wbwSec = state.epoch;
      card.__wbwSig = fp.key;
      bucketOf(fp.key).push(sec);
      SEC_INDEX.push(sec);
      placeSection(sec, card, cards);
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

    /* 每轮收尾都过一遍去重：这是唯一不依赖任何标记、只看纸面实际内容的关卡 */
    dedupeFlow();

    state.cards = cards;
    syncAccount();
    syncFeedActive();
    updateWordCount();
  }

  /* 菜单栏高亮只认用户自己的选择 + 内容是否真换了，绝不由 activeFeedKey()
     探测改写。微博真实 tab 的激活态不写在 aria-selected / class 上，探测
     不可靠：切到关注后它仍可能返回“最新”，过一会儿把高亮改回去，用户就
     看到“内容换了、高亮却还在上个分组”。

     唯一需要回写的情况：点了个 tab 但源站内容根本没换（假切换/点歪）——
     这时内容判据不会置 switchOk，窗口一到就诚实回滚到切换前的分组。 */
  let feedSyncAt = 0;
  /* 结算未决的切组事务：内容换了就锁定用户选择；没换成（假切换/点歪）
     就把高亮退回切换前。render 与兜底定时器都会调，幂等。 */
  /* 高亮绝对锁定：用户点哪个菜单就永远亮哪个，只有用户再点别的菜单才变。
     绝不因为"内容判据/源站探测"回滚——关注和最新的卡片大量重叠，
     靠"内容是不是全新一批"判断切没切成根本不可靠，正是"内容换了高亮
     却退回最新"的元凶。真正的失败（点不到 tab）在 switchFeed 的 !node
     与 giveUp 分支已经处理，那里才会动高亮，这里不再插手。 */
  function resolveSwitch() {
    if (!state.switchFrom) return;
    state.switchFrom = ""; /* 事务结束：锁定用户已选分组，不做任何回滚 */
  }
  function syncFeedActive() {
    if (state.switchFrom) resolveSwitch();
    if (state.feed) return; /* 已有选择：后台探测一律不碰高亮 */
    /* 首屏还没有任何选择时，探测一次做初始化 */
    if (Date.now() - feedSyncAt < 3000) return;
    feedSyncAt = Date.now();
    const key = activeFeedKey();
    if (!key) return;
    state.feed = key;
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

  /* 同一个小容器里还坐着别的分组（推荐 / 最新 / 好友圈）——
     这是“这里是分组栏”最硬的证据，改版改 class 也拆不掉。
     真实的「关注」按钮旁边不可能并排放着“推荐/最新/好友圈”。

     关键修正：旧版只看直接父元素的 children。微博实际把每个 tab 单独包一层
     （<div><a>关注</a></div><div><a>推荐</a></div>…），直接父里只有它自己，
     证据永远取不到 → “关注”被这道闸拦下 → 找不到关注 tab → 切不过去。
     现在往上找最多 4 层，只要某个“小容器”的子树里同时出现 >=2 个不同分组词就算数。 */
  function inFeedRow(n) {
    let p = n && n.parentElement;
    let depth = 0;
    while (p && p.nodeType === 1 && depth < 4) {
      depth++;
      if (p.id === "wbw-shell" || p.id === "wbw-doc" || p.id === "wbw-statusbar") return false;
      try {
        const hit = {};
        let kinds = 0;
        const cand = p.querySelectorAll('a,li,span,div,[role="tab"]');
        const lim = Math.min(cand.length, 150);
        for (let i = 0; i < lim; i++) {
          const c = cand[i];
          /* 我们的 Word 菜单栏里也有这四个词，不能当证据 */
          if (c.closest && c.closest("#wbw-shell,#wbw-doc,#wbw-statusbar")) continue;
          if (c.children && c.children.length > 1) continue;
          /* 去掉角标数字/符号：“关注 3”也按“关注”算 */
          const st = (c.textContent || "").trim().replace(/[\s\d()（）·•]/g, "");
          if (!st || st.length > 6) continue;
          for (let k = 0; k < FEEDS.length; k++) {
            if (FEEDS[k].re.test(st)) {
              hit[FEEDS[k].key] = 1;
              break;
            }
          }
        }
        for (const k in hit) kinds++;
        if (kinds >= 2) return true;
      } catch (e) {}
      p = p.parentElement;
    }
    return false;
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
        /* 微博 tab 常包一层图标/角标，子节点可能 3~4 个。放宽到 5，
           真正的“关注”按钮由后面 looksLikeFollowButton 硬闸挡住，不靠这个数。 */
        if (n.children.length > 5) continue;
        const r = n.getBoundingClientRect();
        /* 尺寸异常大的就不是标签，是容器；拿不到尺寸（隐藏/无布局）时不拦 */
        if (r.height > 72 || r.width > 300) continue;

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

  /* ---------------- 永久闸门（防误关注，不可绕过）----------------
     旧闸门有两个致命漏洞：
       1) 只在 autoClicking 的 80ms 窗口内生效，窗口外一律不管；
       2) 白名单放过 pendingTab 本身——一旦 safeFeedTarget 把关注按钮
          误判成 tab，白名单反而给这次误点开了绿灯。
     用户“又乱关注了几个人”就是这么来的。

     现在改用浏览器级判据 event.isTrusted（脚本无法伪造）：
       · 用户真实点击 → isTrusted === true → 永远放行，绝不干涉正常关注；
       · 程序化点击（el.click() / dispatchEvent）→ isTrusted === false，
         只要落在关注控件上，立即掐断，且常驻、不设任何白名单。
     这样无论 tab 识别逻辑哪天又被微博改版骗过，账号都不会被误操作。 */
  let guardInstalled = false;

  /* 强特征关注控件：button 标签 / class、action-type、data-action 含 follow。
     这类节点无论出现在哪，程序化点击一律拦。 */
  function hardFollowControl(n) {
    if (!n || n.nodeType !== 1) return false;
    let p = n,
      d = 0;
    while (p && p.nodeType === 1 && d < 5) {
      try {
        /* 不能把“是 button”本身当关注特征：微博的「加载更多」「展开全文」
           也都是 button，一律拦会把正常功能点死。真正区分关注控件的是
           action-type/data-action 或 class 里的 follow 字样。 */
        /* 只看这两个属性：微博关注按钮是 action-type="follow" / data-action="follow"。
           绝不能看 data-click —— 分组 tab 本身就用 data-click="follow" 标记，
           把它当关注特征会把真 tab 拦死（切组失效）。 */
        const at = String(p.getAttribute("action-type") || "");
        const da = String(p.getAttribute("data-action") || "");
        if (/^follow(ed)?$/i.test(at) || /^follow(ed)?$/i.test(da)) return true;
        const cls = String(p.className || "");
        if (/(^|[-_ ])(woo-button-follow|btn-follow|follow_btn|btnfollow|user_follow)([-_ ]|$)/i.test(cls)) return true;
      } catch (e) {}
      p = p.parentElement;
      d++;
    }
    return false;
  }

  /* 纯文字「关注」的补充判据——只能按“它待在哪里”判，不能按文字本身判。
     真机教训：分组 tab 本身就是 `<div data-click="follow"><span>关注</span></div>`，
     文字就是「关注」且没有 href。若按文字拦，会把切组用的真 tab 一起拦死。
     真机上会改账号状态的关注按钮一定在卡片或侧栏里，且带 button/action-type
     特征（由 hardFollowControl 负责）。这里只补一层：卡片/侧栏内的「关注」
     文字控件即便某天被改版去掉了 action-type，也仍然拦住。
     分组栏（isTabZone）里的同名文字一律放行，绝不误伤切组。 */
  function textOnlyFollow(n) {
    try {
      if (!FOLLOW_TXT_RE.test((n.textContent || "").trim())) return false;
      /* 顺序很重要：先判危险位置，再判 tab 区。
         卡片/侧栏里的「关注」即便靠近分组栏也必须拦；
         只有确认不在卡片/侧栏、且能证明在分组栏的，才放行。 */
      if (n.closest && n.closest(CARD_SEL)) return true; /* 卡片内 */
      if (inSideBox(n)) return true; /* 侧栏推荐位内 */
      if (isTabZone(n)) return false; /* 分组栏里的「关注」= tab，放行 */
      return false;
    } catch (e) {
      return false;
    }
  }

  function syntheticFollowRisk(t) {
    if (!t || t.nodeType !== 1) return false;
    /* 我们自己的 Word 菜单栏不参与判定 */
    try {
      if (t.closest && t.closest("#wbw-shell,#wbw-doc,#wbw-statusbar")) return false;
    } catch (e) {}
    return hardFollowControl(t) || textOnlyFollow(t);
  }

  function installClickGuard() {
    if (guardInstalled) return;
    guardInstalled = true;
    /* 微博个别控件靠 mousedown/pointerdown 触发，一并覆盖 */
    ["click", "mousedown", "mouseup", "pointerdown", "pointerup"].forEach((type) => {
      document.addEventListener(
        type,
        (ev) => {
          if (ev.isTrusted === true) return; /* 真人操作，无条件放行 */
          if (!syntheticFollowRisk(ev.target)) return;
          try {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            ev.stopPropagation();
          } catch (e) {}
          state.blocked++;
        },
        true
      );
    });
  }

  /* 找到并点一下源页面的同名分组。
     微博切分组后会把 tab 节点重建，缓存的旧节点点上去是空的，
     所以节点一旦断开就强制重建映射再取一次。
     点之前再过一遍安全校验；同一个 tab 节点只点一次（WeakSet），
     杜绝反复点同一处把「关注」按钮一路点下去。 */
  let clickedTabs = typeof WeakSet === "function" ? new WeakSet() : null;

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

    try {
      target.click();
    } catch (e) {}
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
    state.switchFrom = prevFeed && prevFeed !== key ? prevFeed : "";
    state.switchOk = false;
    state.switchSeq++;
    markFeedTab(key);
    /* 兜底：假切换稳定后没有新的 DOM 变化，render 不会再跑，
       靠这个一次性定时器在窗口末主动结算高亮，避免停在没切成的分组。
       用自增序号当身份，防止旧定时器误伤后续的新切组。 */
    const switchToken = state.switchSeq;
    setTimeout(() => {
      if (state.switchSeq !== switchToken) return; /* 已经又切过一次组 */
      resolveSwitch();
    }, 6600);
    /* 每次切组是一次独立会话：同一节点在本会话内只点一次 */
    clickedTabs = new WeakSet();

    const oldCards = state.cards.slice();
    const snap = snapshotCards(state.rawList && state.rawList.length ? state.rawList : oldCards);
    const node = clickFeedTab(key, 0);
    clearDoc(oldCards, snap);

    /* 找不到任何通过安全校验的分组标签：不硬点、不留白，
       把菜单栏亮着的分组退回真实分组，并说清楚是怎么回事 */
    if (!node) {
      /* 找不到安全 tab：高亮仍锁在用户点的分组（高亮=用户意图，绝不回退），
         纸面明确告知不可用。绝不探测回滚——那正是"点关注却跳回最新"。 */
      state.switchFrom = "";
      state.switchOk = false;
      state.swapAt = 0;
      state.prevCards = null;
      markFeedTab(key);
      renderPending("该分组暂不可用：微博页面未找到可切换的标签，请稍候重试");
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
      /* 源站迟迟没吐出新内容：纸面给出明确提示，但高亮保持用户选的分组
         （高亮 = 用户意图，绝不自动回退；这是"点了关注高亮却跳回最新"的根治）。
         不再尝试探测真实分组来回滚——那套在微博上不可靠。 */
      state.switchFrom = ""; /* 撤销未决事务，锁定当前选择 */
      state.switchOk = false;
      state.swapAt = 0;
      state.prevCards = null;
      state.flow.innerHTML = "";
      state.epoch++;
      secBuckets.clear();
      state.count = 0;
      state.figs = 0;
      state.words = 0;
      renderPending("该分组暂无新内容，请稍候或手动刷新微博");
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

  /* 心跳二：只认"卡片正文变了"就重排。
     MutationObserver 只收得到 childList（新增/删除元素节点），可虚拟列表
     换内容时经常只是改已有元素里的文字 —— 一条记录都没有，render 根本不跑。
     用户点刷新、微博自己刷新，纸面就永远停在最初那几条。
     这里每 600ms 比一次当前窗口里卡片的正文指纹，变了才排，
     不比对互动数/时间，避免数字一跳就整篇重绘。 */
  let lastFeedSig = "";
  function feedSig() {
    const list = state.cards || [];
    let n = 0;
    let s = "";
    for (let i = 0; i < list.length && i < 24; i++) {
      const c = list[i];
      if (!c || !c.isConnected) continue;
      n++;
      let t = "";
      try {
        const b = textNodeOf(c);
        t = normText(b ? b.textContent : "").slice(0, 60);
      } catch (e) {}
      s += t + "\u0001";
    }
    return n + "|" + s;
  }
  setInterval(() => {
    if (!state.on || document.hidden || !state.flow) return;
    const sig = feedSig();
    if (sig === lastFeedSig) return;
    lastFeedSig = sig;
    render();
  }, 600);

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
      /* 只做首次初始化：用户已经选过分组就别再用不可靠的探测覆盖 */
      if (state.feed) return;
      const k = activeFeedKey();
      if (k) {
        state.feed = k;
        markFeedTab(k);
      }
    }, 1400);
  }

  /* 只接管信息流页面。超话（/p/）、单条微博（/status/、/n/）、视频页（/tv/）、
     搜索页（s.weibo.com）、登录/设置页的结构跟信息流完全不同，
     硬接管只会把纸排成一份空文档 —— 点进超话"什么都没有"就是这么来的。
     这些页面原样交给微博自己显示。 */
  function canHostPage() {
    let host = "";
    let path = "";
    try {
      host = String(location.hostname || "");
      path = String(location.pathname || "");
    } catch (e) {}
    if (host.indexOf("s.weibo.com") >= 0) return false;
    if (/^\/(p|n|status|tv|signup|login|setting|messages)(\/|$)/.test(path)) return false;
    return true;
  }

  /* 站内是 SPA：点开一条微博、点进超话常常不整页刷新，只是换个路径。
     路径换到不该托管的页面时立刻收起文档视图，把页面还给微博自己。 */
  let lastPath = "";
  function watchPath() {
    let p = "";
    try {
      p = String(location.pathname || "") + String(location.search || "");
    } catch (e) {
      return;
    }
    if (p === lastPath) return;
    lastPath = p;
    if (!canHostPage()) {
      /* 进了超话 / 详情 / 搜索这类页面：收起视图，把页面还给微博。
         记下是"因路径而收"，等回到信息流再自动开回来。 */
      if (state.on) {
        state.parkedByPath = true;
        setOn(false, false);
      }
    } else if (state.parkedByPath) {
      state.parkedByPath = false;
      setOn(true, false);
    }
  }

  function boot() {
    if (!canHostPage()) return;
    buildShell();
    installClickGuard();
    try {
      lastPath = String(location.pathname || "") + String(location.search || "");
    } catch (e) {}
    setInterval(watchPath, 900);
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

  /* 诊断：单条微博的真实结构。间距和展开全文的问题都在"卡片内部结构"上，
     dump 一条出来就能定位正文节点是哪个、展开入口长什么样。 */
  function diagnoseCard() {
    const lines = [];
    let cards = [];
    try {
      cards = document.querySelectorAll(CARD_SEL);
    } catch (e) {}
    lines.push("卡片数: " + cards.length);
    const card = cards[0];
    if (!card) return lines.join("\n");
    lines.push("首条: <" + card.tagName + "> class=" + String(card.className || "").slice(0, 70));

    for (let i = 0; i < S.text.length; i++) {
      let found = [];
      try {
        card.querySelectorAll(S.text[i]).forEach((n) => found.push(n));
      } catch (e) {}
      found.slice(0, 2).forEach((n, k) => {
        lines.push(
          "正文候选[" + S.text[i] + "#" + k + "] len=" + normText(n.textContent).length +
            " tail=[" + String(n.textContent || "").replace(/\s+/g, " ").slice(-24) + "]"
        );
      });
    }

    let ex = [];
    try {
      ex = expandTargets(card);
    } catch (e) {}
    lines.push("展开候选: " + ex.length + "  正文仍以省略号结尾: " + (bodyTailTruncated(card) ? "是" : "否"));
    ex.slice(0, 6).forEach((n) => {
      lines.push(
        "  <" + n.tagName + "> class=" + String(n.className || "").slice(0, 44) +
          " at=" + (n.getAttribute("action-type") || "") +
          " href=" + (n.getAttribute("href") || "") +
          " text=[" + String(n.textContent || "").trim().slice(0, 16) + "]"
      );
    });

    let tb = null;
    try {
      tb = q(card, S.toolbar);
    } catch (e) {}
    lines.push("工具栏: " + (tb ? "<" + tb.tagName + "> class=" + String(tb.className || "").slice(0, 60) : "未命中"));
    if (tb) {
      let items = [];
      try {
        items = tb.querySelectorAll("a,button,span,div,li");
      } catch (e) {}
      lines.push("工具栏节点数: " + items.length);
      items.slice(0, 20).forEach((n) => {
        lines.push(
          "  <" + n.tagName + "> class=" + String(n.className || "").slice(0, 40) +
            " at=" + (n.getAttribute("action-type") || "") +
            " title=" + (n.getAttribute("title") || "") +
            " aria=" + (n.getAttribute("aria-label") || "") +
            " kids=" + (n.children ? n.children.length : 0) +
            " text=[" + String(n.textContent || "").replace(/\s+/g, "").slice(0, 8) + "]"
        );
      });
      let uses = [];
      try {
        tb.querySelectorAll("use").forEach((u) =>
          uses.push(String(u.getAttribute("xlink:href") || u.getAttribute("href") || ""))
        );
      } catch (e) {}
      lines.push("图标 use: " + (uses.slice(0, 14).join(" | ") || "无"));
    }

    let bodyP = [];
    try {
      bodyP = document.querySelectorAll("#wbw-doc .wbw-body .wbw-p");
    } catch (e) {}
    lines.push("纸上段落数: " + bodyP.length + "（首条）");
    return lines.join("\n");
  }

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
      } else if (msg === "wbw-diagnose-card") {
        respond({ report: diagnoseCard() });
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
