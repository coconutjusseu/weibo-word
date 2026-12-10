/* popup */
const $ = (s) => document.querySelector(s);

/* 直接读本扩展 manifest 的版本，和页面注入无关：
   打开 popup 就能看到浏览器当前实际加载的是哪一版。 */
try {
  $("#ver").textContent = "v" + chrome.runtime.getManifest().version;
} catch (e) {}

let tabId = null;

function setEnabledUI(ok) {
  $("#toggle").disabled = !ok;
  $("#boss").disabled = !ok;
  $("#diag").disabled = !ok;
  $("#diagcard").disabled = !ok;
}

async function getTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0];
}

function send(msg) {
  return new Promise((resolve) => {
    if (tabId == null) return resolve(null);
    try {
      chrome.tabs.sendMessage(tabId, msg, (res) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(res || null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

async function refresh() {
  const tab = await getTab();
  if (!tab || tab.id == null) return;
  tabId = tab.id;

  const url = tab.url || "";
  const isWeibo = /^https?:\/\/(www\.|s\.)?weibo\.com\//.test(url);
  $("#host").textContent = isWeibo ? "已注入当前页" : "当前页面不支持文档视图";

  const st = await send("wbw-status");
  if (!st) {
    setEnabledUI(false);
    $("#state").textContent = isWeibo ? "未注入" : "—";
    $("#count").textContent = "—";
    $("#src").textContent = "—";
    $("#skip").textContent = "—";
    $("#scr").textContent = "—";
    $("#figs").textContent = "—";
    $("#dups").textContent = "—";
    $("#blocked").textContent = "—";
    $("#host").className = "sub warn";
    if (isWeibo) $("#host").textContent = "请刷新页面后重试";
    return;
  }
  $("#host").className = "sub";
  $("#state").textContent = st.on ? "已开启" : "已关闭";
  $("#count").textContent = st.count || 0;
  $("#src").textContent = st.src == null ? "—" : st.src;
  $("#skip").textContent = st.skip == null ? "—" : st.skip;
  $("#scr").textContent = st.scr == null ? "—" : st.scr;
  $("#figs").textContent = st.figs || 0;
  $("#dups").textContent = st.dups || 0;
  $("#blocked").textContent = st.blocked == null ? 0 : st.blocked;
  setEnabledUI(true);
}

$("#toggle").addEventListener("click", async () => {
  const st = await send("wbw-toggle");
  if (st) {
    $("#state").textContent = st.on ? "已开启" : "已关闭";
    $("#count").textContent = st.count || 0;
    $("#src").textContent = st.src == null ? "—" : st.src;
    $("#skip").textContent = st.skip == null ? "—" : st.skip;
    $("#scr").textContent = st.scr == null ? "—" : st.scr;
    $("#figs").textContent = st.figs || 0;
    $("#dups").textContent = st.dups || 0;
  $("#blocked").textContent = st.blocked == null ? 0 : st.blocked;
  }
});

$("#boss").addEventListener("click", async () => {
  await send("wbw-boss");
  window.close();
});

$("#diag").addEventListener("click", async () => {
  const res = await send("wbw-diagnose");
  const box = $("#diagout");
  const text = res && res.report ? res.report : "未拿到诊断结果（请确认在微博页且已刷新）";
  box.value = text;
  box.style.display = "block";
  box.focus();
  box.select();
  try { document.execCommand("copy"); } catch (e) {}
});

$("#diagcard").addEventListener("click", async () => {
  const res = await send("wbw-diagnose-card");
  const box = $("#diagout");
  const text = res && res.report ? res.report : "未拿到诊断结果（请确认在微博页且已刷新）";
  box.value = text;
  box.style.display = "block";
  box.focus();
  box.select();
  try { document.execCommand("copy"); } catch (e) {}
});

refresh();
