/**
 * 統計學複習系統 — 練習紀錄收集器
 * 部署成 Google Apps Script「網頁應用程式」，把學生的練習紀錄寫進本試算表。
 * 部署步驟見同資料夾的 README.md。
 *
 * ── 關於 IP ──────────────────────────────────────────────────
 * Apps Script 的 doPost(e) 拿不到用戶端 IP，Google 不提供這個欄位，
 * 任何「在 Apps Script 裡記 IP」的寫法都做不到。因此本程式記的是
 * 學號、姓名與瀏覽器端產生的「裝置識別碼」：可以判斷是不是同一台裝置
 * 重複作答，但無法反推身分或位置。若真的需要 IP，要改用自有伺服器或
 * Cloudflare Worker（可讀 CF-Connecting-IP 標頭）。
 * ─────────────────────────────────────────────────────────────
 */

const LOG_SHEET = '練習紀錄';
const SUM_SHEET = '彙總';

/** 欄位順序。要加欄位就加在陣列尾端，舊資料不會跑掉。 */
const HEAD = [
  '時間', '學號', '姓名', '事件', '複習範圍', '練習模式', '卷別',
  '選擇題數', '答對題數', '選擇題得分', '計算題得分', '總分',
  '用時(分)', '未自評小題', '待訂正', '已訂正',
  '弱點主題', '答錯題號', '本次題號', '備註',
  '裝置識別碼', '作答編號', '紀錄編號', '時區', '瀏覽器'
];

/** 寫進試算表的那一列（鍵要和 HEAD 對得上） */
function rowOf(r) {
  const secs = Number(r.secs || 0);
  const m = {
    '時間': r.at ? new Date(r.at) : new Date(),
    '學號': String(r.sid || ''),
    '姓名': String(r.name || ''),
    '事件': String(r.ev || ''),
    '複習範圍': String(r.scope_name || r.scope || ''),
    '練習模式': String(r.mode || ''),
    '卷別': String(r.label || ''),
    '選擇題數': num(r.n_mc),
    '答對題數': num(r.mc_right),
    '選擇題得分': num(r.mc_pts),
    '計算題得分': num(r.calc_pts),
    '總分': num(r.score),
    '用時(分)': (r.secs === undefined ? '' : Math.round(secs / 6) / 10),
    '未自評小題': num(r.self_pending),
    '待訂正': num(r.wrong_n),
    '已訂正': num(r.fixed_n),
    '弱點主題': String(r.weak || ''),
    '答錯題號': String(r.wrong_ids || ''),
    '本次題號': String(r.qids || ''),
    '備註': String(r.note || ''),
    '裝置識別碼': String(r.uid || ''),
    '作答編號': String(r.aid || ''),
    '紀錄編號': String(r.rid || ''),
    '時區': String(r.tz || ''),
    '瀏覽器': String(r.ua || '')
  };
  return HEAD.map(h => (m[h] === undefined ? '' : m[h]));
}

function num(v) {
  const x = Number(v);
  return (v === undefined || v === null || v === '' || !isFinite(x)) ? '' : x;
}

/* ── 網頁應用程式進入點 ───────────────────────────────────── */

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) return json({ ok: false, error: 'no body' });
    const rec = JSON.parse(e.postData.contents);
    if (!rec || typeof rec !== 'object') return json({ ok: false, error: 'bad payload' });

    const lock = LockService.getScriptLock();
    lock.waitLock(25000);                       // 同時交卷也不會互相覆蓋
    try {
      const sh = logSheet();
      if (rec.rid && seenBefore(sh, String(rec.rid))) return json({ ok: true, dup: true });
      sh.appendRow(rowOf(rec));
    } finally {
      lock.releaseLock();
    }
    return json({ ok: true });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

/** 瀏覽器直接開這個網址時的回應，用來確認部署成功 */
function doGet() {
  const sh = logSheet();
  return json({ ok: true, rows: Math.max(0, sh.getLastRow() - 1) });
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ── 試算表 ──────────────────────────────────────────────── */

function logSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(LOG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(LOG_SHEET);
  }
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEAD);
    sh.getRange(1, 1, 1, HEAD.length).setFontWeight('bold').setBackground('#eef1f7');
    sh.setFrozenRows(1);
    sh.getRange('A2:A').setNumberFormat('yyyy/mm/dd hh:mm');
  }
  return sh;
}

/**
 * 重送、或 sendBeacon 與 fetch 撞在一起時會出現同一筆紀錄送兩次，
 * 用紀錄編號擋掉。只看最近 800 列，避免每次都整張表掃一遍。
 */
function seenBefore(sh, rid) {
  const col = HEAD.indexOf('紀錄編號') + 1;
  const last = sh.getLastRow();
  if (last < 2) return false;
  const from = Math.max(2, last - 799);
  const vals = sh.getRange(from, col, last - from + 1, 1).getValues();
  for (let i = 0; i < vals.length; i++) if (String(vals[i][0]) === rid) return true;
  return false;
}

/* ── 彙總：一位學生一列，供平時成績參考 ─────────────────── */

function buildSummary() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = logSheet();
  const last = sh.getLastRow();
  let out = ss.getSheetByName(SUM_SHEET) || ss.insertSheet(SUM_SHEET);
  out.clear();

  const cols = ['學號', '姓名', '練習次數', '平均分', '最高分', '總練習時間(分)',
                '最後練習', '最後待訂正', '最後已訂正', '練習過的範圍', '裝置數'];
  out.appendRow(cols);
  out.getRange(1, 1, 1, cols.length).setFontWeight('bold').setBackground('#eef1f7');
  out.setFrozenRows(1);
  if (last < 2) return;

  const idx = {};
  HEAD.forEach((h, i) => idx[h] = i);
  const rows = sh.getRange(2, 1, last - 1, HEAD.length).getValues();

  // 同一次作答（作答編號）只算一次，取時間最晚的那一筆（自評後的分數才是最終分數）
  const attempts = {};
  const people = {};
  rows.forEach(r => {
    const sid = String(r[idx['學號']] || '').trim();
    if (!sid) return;
    const p = people[sid] || (people[sid] = {
      name: '', secs: 0, scopes: {}, devices: {},
      lastAt: null, wrong: '', fixed: ''
    });
    if (r[idx['姓名']]) p.name = String(r[idx['姓名']]);
    if (r[idx['裝置識別碼']]) p.devices[String(r[idx['裝置識別碼']])] = 1;
    const t = r[idx['時間']] instanceof Date ? r[idx['時間']] : null;
    if (t && (!p.lastAt || t > p.lastAt)) p.lastAt = t;

    const ev = String(r[idx['事件']] || '');
    if (ev !== '練習' && ev !== '自評後更新') return;
    const aid = String(r[idx['作答編號']] || '') || ('r' + Math.random());
    const prev = attempts[aid];
    if (!prev || (t && prev.t && t > prev.t) || (t && !prev.t)) {
      attempts[aid] = { t: t, sid: sid, score: Number(r[idx['總分']]) || 0,
                        mins: Number(r[idx['用時(分)']]) || 0,
                        scope: String(r[idx['複習範圍']] || ''),
                        wrong: r[idx['待訂正']], fixed: r[idx['已訂正']] };
    }
  });

  const agg = {};
  Object.keys(attempts).forEach(aid => {
    const a = attempts[aid];
    const g = agg[a.sid] || (agg[a.sid] = { n: 0, sum: 0, max: 0, mins: 0, at: null });
    g.n++; g.sum += a.score; g.max = Math.max(g.max, a.score); g.mins += a.mins;
    if (!g.at || (a.t && a.t > g.at)) {
      g.at = a.t;
      const p = people[a.sid];
      p.wrong = a.wrong; p.fixed = a.fixed;
    }
    if (a.scope) people[a.sid].scopes[a.scope] = 1;
  });

  const data = Object.keys(people).sort().map(sid => {
    const p = people[sid], g = agg[sid] || { n: 0, sum: 0, max: 0, mins: 0 };
    return [sid, p.name, g.n,
            g.n ? Math.round(g.sum / g.n * 10) / 10 : '',
            g.n ? g.max : '',
            Math.round(g.mins * 10) / 10,
            p.lastAt || '', p.wrong, p.fixed,
            Object.keys(p.scopes).join('、'),
            Object.keys(p.devices).length];
  });
  if (data.length) {
    out.getRange(2, 1, data.length, cols.length).setValues(data);
    out.getRange(2, 7, data.length, 1).setNumberFormat('yyyy/mm/dd hh:mm');
  }
  out.autoResizeColumns(1, cols.length);
}

/* ── 選單 ────────────────────────────────────────────────── */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('複習系統')
    .addItem('重新整理彙總', 'buildSummary')
    .addItem('建立工作表與標題列', 'logSheet')
    .addToUi();
}
