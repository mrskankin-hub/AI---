/**
 * ミヤテック 現場ログ — 共有用 Google Apps Script
 *
 * スプレッドシートの「拡張機能 > Apps Script」に貼り付けて使います。
 * 1. このコードを貼って保存
 * 2. 関数「setup」を一度実行（シートと写真フォルダを作り、合言葉を設定）
 * 3. デプロイ > 新しいデプロイ > 種類「ウェブアプリ」
 *    実行ユーザー：自分 ／ アクセスできるユーザー：全員
 * 4. 表示された URL（…/exec）をアプリに設定
 */

const SITE_SHEET = '現場';
const NOTE_SHEET = '振り返りメモ';
const PHOTO_FOLDER = 'ミヤテック 現場ログ 写真';
// 列の並び（スプレッドシートの見出しと同じ順）
const COLS = [
  ['id', 'id'], ['date', '開始日'], ['endDate', '終了日'], ['name', '現場名'], ['client', 'お客様・元請'],
  ['category', '作業区分'], ['address', '住所'], ['lat', '緯度'], ['lng', '経度'], ['members', '同行者'],
  ['rating', '評価'], ['memo', 'メモ'], ['photos', '写真'], ['createdAt', '作成'], ['updatedAt', '更新'],
];

function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SITE_SHEET) || ss.insertSheet(SITE_SHEET);
  sh.getRange(1, 1, 1, COLS.length).setValues([COLS.map((c) => c[1])]).setFontWeight('bold');
  sh.getRange('A:M').setNumberFormat('@'); // 日付などを文字のまま保存
  sh.setFrozenRows(1);
  let nh = ss.getSheetByName(NOTE_SHEET) || ss.insertSheet(NOTE_SHEET);
  nh.getRange(1, 1, 1, 2).setValues([['月', 'メモ']]).setFontWeight('bold');
  nh.getRange('A:B').setNumberFormat('@');
  nh.setFrozenRows(1);
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('KEY')) props.setProperty('KEY', Utilities.getUuid().replace(/-/g, '').slice(0, 6));
  photoFolder_();
  Logger.log('準備できました。合言葉：' + props.getProperty('KEY'));
}

function doGet() {
  return ContentService.createTextOutput('ミヤテック 現場ログ API は動いています');
}

function doPost(e) {
  let res;
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.key !== PropertiesService.getScriptProperties().getProperty('KEY')) throw new Error('合言葉が違います');
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      if (req.action === 'list') res = { sites: listSites_(), notes: listNotes_() };
      else if (req.action === 'putSite') res = { site: putSite_(req.site) };
      else if (req.action === 'deleteSite') { deleteSite_(req.id); res = {}; }
      else if (req.action === 'putNote') { putNote_(req.month, req.text); res = {}; }
      else if (req.action === 'ping') res = {};
      else throw new Error('不明な操作: ' + req.action);
    } finally {
      lock.releaseLock();
    }
    res.ok = true;
  } catch (err) {
    res = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(res)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- 現場 ----------
function sheet_(name) { return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name); }
function str_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  return v === null || v === undefined ? '' : String(v);
}

function listSites_() {
  const sh = sheet_(SITE_SHEET);
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, COLS.length).getValues()
    .filter((r) => r[0] && r[1])
    .map((r) => {
      const o = {};
      COLS.forEach(([k], i) => { o[k] = r[i]; });
      ['id', 'date', 'endDate', 'name', 'client', 'category', 'address', 'members', 'memo'].forEach((k) => { o[k] = str_(o[k]); });
      o.lat = o.lat === '' ? null : Number(o.lat);
      o.lng = o.lng === '' ? null : Number(o.lng);
      o.rating = Number(o.rating) || 0;
      o.photos = str_(o.photos).split('\n').map((s) => s.trim()).filter(Boolean);
      o.createdAt = Number(o.createdAt) || 0;
      o.updatedAt = Number(o.updatedAt) || 0;
      return o;
    });
}

function findRow_(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}

function putSite_(s) {
  if (!s || !s.id || !s.date) throw new Error('現場のデータが足りません');
  // 写真：新しく撮ったもの（data:）はドライブに保存して URL に置き換える
  s.photos = (s.photos || []).map((p) => (String(p).indexOf('data:') === 0 ? savePhoto_(p, s.id) : p));
  const row = COLS.map(([k]) => {
    const v = s[k];
    if (k === 'photos') return s.photos.join('\n');
    return v === null || v === undefined ? '' : v;
  });
  const sh = sheet_(SITE_SHEET);
  const r = findRow_(sh, s.id);
  if (r > 0) sh.getRange(r, 1, 1, COLS.length).setValues([row]);
  else sh.appendRow(row);
  return s;
}

function deleteSite_(id) {
  const sh = sheet_(SITE_SHEET);
  const r = findRow_(sh, id);
  if (r > 0) sh.deleteRow(r);
}

// ---------- 写真 ----------
function photoFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* 作り直す */ } }
  const f = DriveApp.createFolder(PHOTO_FOLDER);
  props.setProperty('FOLDER_ID', f.getId());
  return f;
}

function savePhoto_(dataUrl, siteId) {
  const m = String(dataUrl).match(/^data:([^;]+);base64,(.*)$/);
  if (!m) return dataUrl;
  const name = siteId + '_' + Date.now() + '.jpg';
  const file = photoFolder_().createFile(Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], name));
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return 'https://drive.google.com/thumbnail?id=' + file.getId() + '&sz=w1280';
}

// ---------- 振り返りメモ ----------
function listNotes_() {
  const sh = sheet_(NOTE_SHEET);
  const last = sh.getLastRow();
  const o = {};
  if (last < 2) return o;
  sh.getRange(2, 1, last - 1, 2).getValues().forEach((r) => {
    const k = r[0] instanceof Date ? Utilities.formatDate(r[0], 'Asia/Tokyo', 'yyyy-MM') : String(r[0]);
    if (k) o[k] = String(r[1] || '');
  });
  return o;
}

function putNote_(month, text) {
  const sh = sheet_(NOTE_SHEET);
  const r = findRow_(sh, month);
  if (r > 0) sh.getRange(r, 2).setValue(text || '');
  else sh.appendRow([month, text || '']);
}
