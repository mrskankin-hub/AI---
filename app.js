/* ミヤテック 現場ログ
 * データは Google スプレッドシート（Apps Script 経由）に保存して全端末で共有します。
 * 端末のブラウザ内 (IndexedDB) にも控えを持ち、通信できないときは後でまとめて送ります。
 */
(() => {
  'use strict';

  // ---------- 定数・ユーティリティ ----------
  const DEFAULT_CENTER = [35.681, 139.767]; // 現場未登録時の地図中心（東京駅）
  const TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  const TILE_ATTR = '&copy; OpenStreetMap contributors';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const pad = (n) => String(n).padStart(2, '0');
  const ymKey = (y, m) => `${y}-${pad(m)}`; // m: 1-12
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const fmtDate = (s) => { if (!s) return ''; const [y, m, d] = s.split('-').map(Number); const w = new Date(y, m - 1, d).getDay(); return `${m}/${d}(${WD[w]})`; };
  const stars = (n) => n > 0 ? '★'.repeat(n) : '';

  // ---------- IndexedDB ----------
  const DB_NAME = 'miyatech-genba';
  let db;
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('sites')) d.createObjectStore('sites', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'month' });
        // 共有先へまだ送れていない変更
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      const r = fn(s);
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
    });
  }
  const dbAll = (store) => tx(store, 'readonly', (s) => s.getAll());
  const dbPut = (store, v) => tx(store, 'readwrite', (s) => s.put(v));
  const dbDel = (store, k) => tx(store, 'readwrite', (s) => s.delete(k));
  const dbClear = (store) => tx(store, 'readwrite', (s) => s.clear());
  const outAdd = (op) => tx('outbox', 'readwrite', (s) => s.add(op));

  // ---------- 共有（Google スプレッドシート） ----------
  // Apps Script ウェブアプリの URL（…/exec）。合言葉は端末ごとに一度だけ入力
  const SYNC_URL = 'https://script.google.com/macros/s/AKfycbzECvd7qRFHRka5KxCs7gJMvENGpTsAvthYoZ9_1-X2-VoDB3pBwvpfmaH717FwEFYFlQ/exec';
  const syncUrl = () => localStorage.getItem('genba-url') || SYNC_URL;
  const syncKey = () => localStorage.getItem('genba-key') || '';
  const syncOn = () => !!(syncUrl() && syncKey());
  let syncError = '';

  async function api(action, body = {}) {
    const r = await fetch(syncUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // プリフライトなしで送る
      body: JSON.stringify({ ...body, action, key: syncKey() }),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || '共有先でエラー');
    return j;
  }

  async function queue(op) {
    await outAdd(op);
    flush();
  }

  let flushing = false;
  async function flush() {
    if (flushing || !syncOn()) { updateSyncBadge(); return; }
    flushing = true;
    updateSyncBadge();
    try {
      const ops = await dbAll('outbox');
      for (const op of ops) {
        const { seq, ...body } = op;
        const res = await api(op.action, body);
        // 写真はドライブの URL に置き換わって戻ってくる
        if (op.action === 'putSite' && res.site) {
          const cur = state.sites.find((x) => x.id === res.site.id);
          if (cur && cur.updatedAt === op.site.updatedAt) {
            cur.photos = res.site.photos;
            await dbPut('sites', cur);
          }
        }
        await dbDel('outbox', seq);
      }
      syncError = '';
    } catch (err) {
      syncError = err.message || String(err);
    } finally {
      flushing = false;
      updateSyncBadge();
    }
  }

  // 共有先の内容で端末の控えを置き換える（未送信があるときは先に送る）
  let pulling = false;
  async function pull() {
    if (pulling || !syncOn()) { updateSyncBadge(); return; }
    pulling = true;
    updateSyncBadge();
    try {
      await flush();
      if ((await dbAll('outbox')).length) return;
      const res = await api('list');
      const remoteIds = new Set(res.sites.map((s) => s.id));
      let sites = res.sites;
      const notes = { ...(res.notes || {}) };
      // この端末で初めて共有につないだとき：端末にだけある記録を共有先へ送る
      if (!localStorage.getItem('genba-shared-once')) {
        const extra = state.sites.filter((s) => !remoteIds.has(s.id));
        for (const s of extra) await outAdd({ action: 'putSite', site: s });
        for (const [month, text] of Object.entries(state.notes)) {
          if (text && !notes[month]) { notes[month] = text; await outAdd({ action: 'putNote', month, text }); }
        }
        sites = sites.concat(extra);
        localStorage.setItem('genba-shared-once', '1');
      }
      await dbClear('sites');
      for (const s of sites) await dbPut('sites', s);
      await dbClear('notes');
      for (const [month, text] of Object.entries(notes)) await dbPut('notes', { month, text });
      await loadAll();
      syncError = '';
      render();
    } catch (err) {
      syncError = err.message || String(err);
    } finally {
      pulling = false;
      updateSyncBadge();
    }
    flush();
  }

  async function updateSyncBadge() {
    const el = $('#sync-status');
    if (!el) return;
    const n = db ? (await dbAll('outbox')).length : 0;
    let text, cls;
    if (!syncOn()) { text = '共有：未設定'; cls = 'warn'; }
    else if (syncError) { text = n ? `未送信 ${n}件` : '共有：つながりません'; cls = 'warn'; }
    else if (n || flushing || pulling) { text = '同期中…'; cls = ''; }
    else { text = '☁ 共有中'; cls = 'good'; }
    el.textContent = text;
    el.className = 'sync ' + cls;
    el.title = syncError || '';
  }

  // 共有の設定（prompt() が使えないブラウザがあるので画面内の入力欄で）
  function setupSync() {
    const f = $('#sync-form');
    f.key.value = syncKey();
    f.url.value = localStorage.getItem('genba-url') || '';
    $('#sync-msg').textContent = syncError ? `前回のエラー：${syncError}` : '';
    $('#dlg-sync').showModal();
  }
  $('#sync-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const u = f.url.value.trim();
    if (u) localStorage.setItem('genba-url', u); else localStorage.removeItem('genba-url');
    localStorage.setItem('genba-key', f.key.value.trim());
    if (!syncOn()) { $('#sync-msg').textContent = '合言葉を入れてください'; return; }
    $('#sync-msg').textContent = 'つないでいます…';
    syncError = '';
    await pull();
    if (syncError) { $('#sync-msg').textContent = `つながりませんでした：${syncError}`; return; }
    $('#dlg-sync').close();
  });

  // ---------- 状態 ----------
  const now = new Date();
  const state = {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    view: 'list',
    sites: [],
    notes: {},
    query: '',
    pickerYear: now.getFullYear(),
  };

  // その月に含まれる現場（開始〜終了がその月に重なるもの）
  function sitesInMonth(y, m, list = state.sites) {
    const first = `${ymKey(y, m)}-01`;
    const last = `${ymKey(y, m)}-31`;
    return list
      .filter((s) => { const end = s.endDate && s.endDate >= s.date ? s.endDate : s.date; return s.date <= last && end >= first; })
      .sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0));
  }
  function countByMonth() {
    const c = {};
    for (const s of state.sites) {
      const end = s.endDate && s.endDate >= s.date ? s.endDate : s.date;
      let [y, m] = s.date.split('-').map(Number);
      const [ey, em] = end.split('-').map(Number);
      while (y < ey || (y === ey && m <= em)) {
        const k = ymKey(y, m); c[k] = (c[k] || 0) + 1;
        m++; if (m > 12) { m = 1; y++; }
      }
    }
    return c;
  }
  const curKey = () => ymKey(state.year, state.month);

  // ---------- 描画: 共通 ----------
  function render() {
    $('#month-label').textContent = `${state.year}年 ${state.month}月 ▾`;
    if (state.view === 'list') renderList();
    if (state.view === 'map') renderMap();
    if (state.view === 'review') renderReview();
  }

  function siteCard(s) {
    const thumb = s.photos && s.photos[0]
      ? `<img class="thumb" src="${s.photos[0]}" alt="">`
      : `<div class="thumb">🏗️</div>`;
    const range = s.endDate && s.endDate !== s.date ? `${fmtDate(s.date)}〜${fmtDate(s.endDate)}` : fmtDate(s.date);
    return `<div class="site-card" data-id="${s.id}">
      ${thumb}
      <div class="info">
        <div class="title">${esc(s.name)}</div>
        <div class="sub">${range}${s.client ? ' ・ ' + esc(s.client) : ''}</div>
        <div class="sub">${s.address ? '📍 ' + esc(s.address) : (s.lat ? '📍 位置登録済み' : '<span class="muted">位置未登録</span>')}</div>
        <div>${s.category ? `<span class="chip">${esc(s.category)}</span>` : ''}<span class="stars">${stars(+s.rating)}</span></div>
      </div>
    </div>`;
  }

  // ---------- 一覧 ----------
  function renderList() {
    const listEl = $('#site-list');
    const sumEl = $('#month-summary');
    const q = state.query.trim().toLowerCase();

    if (q) {
      const hits = state.sites
        .filter((s) => [s.name, s.address, s.memo, s.client, s.category, s.members].join(' ').toLowerCase().includes(q))
        .sort((a, b) => b.date.localeCompare(a.date));
      sumEl.innerHTML = `<div class="stat"><b>${hits.length}</b><span>検索結果（全期間）</span></div>`;
      listEl.innerHTML = hits.length ? hits.map(siteCard).join('') : `<div class="empty">該当する現場がありません</div>`;
      return;
    }

    const list = sitesInMonth(state.year, state.month);
    const days = new Set();
    list.forEach((s) => {
      const end = s.endDate && s.endDate >= s.date ? s.endDate : s.date;
      for (let d = new Date(s.date); d <= new Date(end); d.setDate(d.getDate() + 1)) {
        if (d.getFullYear() === state.year && d.getMonth() + 1 === state.month) days.add(d.getDate());
      }
    });
    const clients = new Set(list.map((s) => s.client).filter(Boolean));
    sumEl.innerHTML = `
      <div class="stat"><b>${list.length}</b><span>現場数</span></div>
      <div class="stat"><b>${days.size}</b><span>稼働日数</span></div>
      <div class="stat"><b>${clients.size}</b><span>お客様数</span></div>`;

    if (!list.length) {
      listEl.innerHTML = `<div class="empty"><div class="big">🗂️</div>この月の現場はまだありません。<br>右下の「＋」から追加できます。</div>`;
      return;
    }
    // 日付ごとにグループ化
    const groups = {};
    list.forEach((s) => {
      const key = s.date < `${curKey()}-01` ? `${curKey()}-01` : s.date; // 前月から続く現場は1日に
      (groups[key] = groups[key] || []).push(s);
    });
    listEl.innerHTML = Object.keys(groups).sort().map((d) =>
      `<div class="day-group"><h3>${fmtDate(d)}</h3>${groups[d].map(siteCard).join('')}</div>`).join('');
  }

  // ---------- マップ ----------
  // 地図の種類：標準地図（OpenStreetMap）／航空写真（国土地理院）。選択は端末に記憶
  function addBaseLayers(m) {
    const layers = {
      '地図': L.tileLayer(TILE_URL, { attribution: TILE_ATTR, maxZoom: 19 }),
      '航空写真': L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg', {
        attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">国土地理院</a>', maxZoom: 20, maxNativeZoom: 18 }),
    };
    const saved = localStorage.getItem('genba-base') || '地図';
    (layers[saved] || layers['地図']).addTo(m);
    L.control.layers(layers, null, { position: 'topright' }).addTo(m);
    m.on('baselayerchange', (e) => localStorage.setItem('genba-base', e.name));
  }
  let map, mapLayer;
  function ensureMap() {
    if (map) return;
    map = L.map('map', { zoomControl: true }).setView(DEFAULT_CENTER, 10);
    addBaseLayers(map);
    mapLayer = L.layerGroup().addTo(map);
  }
  function numIcon(n, old) {
    return L.divIcon({ className: '', html: `<div class="num-marker${old ? ' old' : ''}">${n}</div>`, iconSize: [28, 28], iconAnchor: [14, 14], popupAnchor: [0, -14] });
  }
  function popupHtml(s) {
    return `<div class="popup-title">${esc(s.name)}</div>
      <div>${fmtDate(s.date)}${s.client ? ' ・ ' + esc(s.client) : ''}</div>
      ${s.address ? `<div class="small muted">${esc(s.address)}</div>` : ''}
      <div><span class="popup-link" data-open="${s.id}">詳細を見る</span> ・
      <a href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}" target="_blank" rel="noopener">経路</a></div>`;
  }
  function renderMap(focusId) {
    ensureMap();
    setTimeout(() => map.invalidateSize(), 0);
    mapLayer.clearLayers();
    const scope = $('input[name=map-scope]:checked').value;
    const monthList = sitesInMonth(state.year, state.month).filter((s) => s.lat != null && s.lat !== '');
    const bounds = [];
    let focusMarker;

    if (scope === 'all') {
      const monthIds = new Set(monthList.map((s) => s.id));
      state.sites.filter((s) => s.lat != null && s.lat !== '' && !monthIds.has(s.id)).forEach((s) => {
        const mk = L.marker([s.lat, s.lng], { icon: numIcon('·', true) }).bindPopup(popupHtml(s)).addTo(mapLayer);
        bounds.push([s.lat, s.lng]);
        if (s.id === focusId) focusMarker = mk;
      });
    }
    // この月の現場は日付順に番号付け、移動順を点線で表示
    const path = [];
    monthList.forEach((s, i) => {
      const ll = [+s.lat, +s.lng];
      const mk = L.marker(ll, { icon: numIcon(i + 1), zIndexOffset: 1000 }).bindPopup(popupHtml(s)).addTo(mapLayer);
      bounds.push(ll); path.push(ll);
      if (s.id === focusId) focusMarker = mk;
    });
    if (path.length > 1) L.polyline(path, { color: '#2e75b6', weight: 2, dashArray: '6 6', opacity: 0.7 }).addTo(mapLayer);

    if (focusMarker) {
      map.setView(focusMarker.getLatLng(), 15);
      focusMarker.openPopup();
    } else if (bounds.length === 1) {
      map.setView(bounds[0], 14);
    } else if (bounds.length > 1) {
      map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
    }
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-open]');
    if (t) openDetail(t.dataset.open);
  });
  $$('input[name=map-scope]').forEach((r) => r.addEventListener('change', () => renderMap()));

  // ---------- 振り返り ----------
  function renderReview() {
    const el = $('#review');
    const key = curKey();
    const list = sitesInMonth(state.year, state.month);
    const counts = countByMonth();

    // 直近12ヶ月のグラフ
    const months = [];
    for (let i = 11; i >= 0; i--) {
      let y = state.year, m = state.month - i;
      while (m < 1) { m += 12; y--; }
      months.push({ y, m, k: ymKey(y, m), n: counts[ymKey(y, m)] || 0 });
    }
    const max = Math.max(1, ...months.map((x) => x.n));
    const prev = months[10].n;
    const diff = list.length - prev;
    const diffTxt = diff === 0 ? '前月と同じ' : diff > 0 ? `前月より +${diff}` : `前月より ${diff}`;

    // カレンダー
    const first = new Date(state.year, state.month - 1, 1).getDay();
    const lastDay = new Date(state.year, state.month, 0).getDate();
    const perDay = {};
    list.forEach((s) => {
      const end = s.endDate && s.endDate >= s.date ? s.endDate : s.date;
      for (let d = new Date(s.date); d <= new Date(end); d.setDate(d.getDate() + 1)) {
        if (d.getFullYear() === state.year && d.getMonth() + 1 === state.month) perDay[d.getDate()] = (perDay[d.getDate()] || 0) + 1;
      }
    });
    let cal = WD.map((w) => `<div class="dow">${w}</div>`).join('');
    for (let i = 0; i < first; i++) cal += '<div></div>';
    for (let d = 1; d <= lastDay; d++) {
      const n = perDay[d] || 0;
      cal += `<div class="cell${n ? ' has' : ''}${n > 1 ? ' many' : ''}" ${n ? `data-day="${d}"` : ''}>${d}${n ? `<small>${n}件</small>` : ''}</div>`;
    }

    const tally = (field) => {
      const t = {};
      list.forEach((s) => { const v = (s[field] || '').trim(); if (v) t[v] = (t[v] || 0) + 1; });
      return Object.entries(t).sort((a, b) => b[1] - a[1]).slice(0, 5);
    };
    const rankHtml = (arr) => arr.length ? `<ul class="rank">${arr.map(([k, v]) => `<li><span>${esc(k)}</span><b>${v}件</b></li>`).join('')}</ul>` : '<p class="muted small">データなし</p>';
    const best = list.filter((s) => +s.rating >= 4);

    el.innerHTML = `
      <div class="month-summary">
        <div class="stat"><b>${list.length}</b><span>${state.month}月の現場数</span></div>
        <div class="stat"><b>${Object.keys(perDay).length}</b><span>稼働日数</span></div>
        <div class="stat"><b style="font-size:16px">${diffTxt}</b><span>前月比</span></div>
      </div>
      <div class="review-card">
        <h3>直近12ヶ月の現場数</h3>
        <div class="bars">${months.map((x) => `
          <div class="bar-col" data-ym="${x.k}">
            <div class="bar-val">${x.n || ''}</div>
            <div class="bar${x.k === key ? ' cur' : ''}" style="height:${(x.n / max) * 100}%"></div>
            <div class="bar-lbl">${x.m}月</div>
          </div>`).join('')}</div>
      </div>
      <div class="review-card">
        <h3>${state.month}月のカレンダー</h3>
        <div class="calendar">${cal}</div>
      </div>
      <div class="review-card"><h3>お客様・元請（件数順）</h3>${rankHtml(tally('client'))}</div>
      <div class="review-card"><h3>作業区分</h3>${rankHtml(tally('category'))}</div>
      ${best.length ? `<div class="review-card"><h3>高評価の現場 (★4以上)</h3>${best.map(siteCard).join('')}</div>` : ''}
      <div class="review-card">
        <h3>${state.month}月の振り返りメモ <span id="note-saved" class="saved-msg"></span></h3>
        <textarea id="month-note" class="notes-area" placeholder="今月よかったこと・反省点・来月の目標など">${esc(state.notes[key] || '')}</textarea>
      </div>`;

    $$('.bar-col', el).forEach((b) => b.addEventListener('click', () => {
      const [y, m] = b.dataset.ym.split('-').map(Number); setMonth(y, m);
    }));
    $$('.cell.has', el).forEach((c) => c.addEventListener('click', () => {
      const d = +c.dataset.day;
      const ds = `${key}-${pad(d)}`;
      const hit = list.find((s) => s.date <= ds && (s.endDate || s.date) >= ds);
      if (hit) openDetail(hit.id);
    }));
    let timer;
    $('#month-note').addEventListener('input', (e) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        state.notes[key] = e.target.value;
        await dbPut('notes', { month: key, text: e.target.value });
        queue({ action: 'putNote', month: key, text: e.target.value });
        $('#note-saved').textContent = '保存しました';
        setTimeout(() => { const s = $('#note-saved'); if (s) s.textContent = ''; }, 1500);
      }, 500);
    });
  }

  // ---------- 月の切り替え ----------
  function setMonth(y, m) {
    while (m < 1) { m += 12; y--; }
    while (m > 12) { m -= 12; y++; }
    state.year = y; state.month = m;
    render();
  }
  $('#prev-month').onclick = () => setMonth(state.year, state.month - 1);
  $('#next-month').onclick = () => setMonth(state.year, state.month + 1);
  $('#month-label').onclick = () => { state.pickerYear = state.year; renderMonthPicker(); $('#dlg-month').showModal(); };
  function renderMonthPicker() {
    const counts = countByMonth();
    $('#year-label').textContent = `${state.pickerYear}年`;
    $('#month-grid').innerHTML = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1, k = ymKey(state.pickerYear, m), n = counts[k] || 0;
      const cur = state.pickerYear === state.year && m === state.month;
      return `<button data-m="${m}" class="${cur ? 'current' : ''}">${m}月<span class="cnt">${n ? n + '件' : '&nbsp;'}</span></button>`;
    }).join('');
    $$('#month-grid button').forEach((b) => b.onclick = () => { setMonth(state.pickerYear, +b.dataset.m); $('#dlg-month').close(); });
  }
  $('#year-prev').onclick = () => { state.pickerYear--; renderMonthPicker(); };
  $('#year-next').onclick = () => { state.pickerYear++; renderMonthPicker(); };

  // スワイプで月移動（一覧・振り返り）
  let tStart = null;
  $('main').addEventListener('touchstart', (e) => { if (state.view !== 'map') tStart = [e.touches[0].clientX, e.touches[0].clientY]; }, { passive: true });
  $('main').addEventListener('touchend', (e) => {
    if (!tStart) return;
    const dx = e.changedTouches[0].clientX - tStart[0], dy = e.changedTouches[0].clientY - tStart[1];
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 2) setMonth(state.year, state.month + (dx < 0 ? 1 : -1));
    tStart = null;
  });

  // ---------- タブ ----------
  function setView(v) {
    state.view = v;
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === v));
    $$('.view').forEach((s) => s.classList.toggle('active', s.id === `view-${v}`));
    render();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));

  // ---------- 検索 ----------
  $('#search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });
  $('#site-list').addEventListener('click', (e) => { const c = e.target.closest('.site-card'); if (c) openDetail(c.dataset.id); });
  $('#review').addEventListener('click', (e) => { const c = e.target.closest('.site-card'); if (c) openDetail(c.dataset.id); });

  // ---------- ダイアログ共通 ----------
  $$('dialog').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) d.close(); if (e.target === d) d.close(); });
  });

  // ---------- 詳細 ----------
  let detailId = null;
  function openDetail(id) {
    const s = state.sites.find((x) => x.id === id);
    if (!s) return;
    detailId = id;
    $('#detail-title').textContent = s.name;
    const range = s.endDate && s.endDate !== s.date ? `${s.date} 〜 ${s.endDate}` : s.date;
    const row = (k, v) => v ? `<dt>${k}</dt><dd>${v}</dd>` : '';
    $('#detail-body').innerHTML = `
      <dl class="meta">
        ${row('日付', esc(range))}
        ${row('お客様', esc(s.client))}
        ${row('作業区分', esc(s.category))}
        ${row('住所', esc(s.address))}
        ${row('同行者', esc(s.members))}
        ${row('評価', `<span class="stars">${stars(+s.rating)}</span>`)}
        ${s.lat ? row('地図', `<a href="https://www.google.com/maps/search/?api=1&query=${s.lat},${s.lng}" target="_blank" rel="noopener">Googleマップで開く</a>`) : ''}
      </dl>
      ${s.memo ? `<div class="memo">${esc(s.memo)}</div>` : ''}
      ${s.photos && s.photos.length ? `<div class="photos">${s.photos.map((p) => `<img src="${p}" alt="" data-full>`).join('')}</div>` : ''}
      <p class="muted small">登録: ${new Date(s.createdAt).toLocaleString('ja-JP')}${s.updatedAt && s.updatedAt !== s.createdAt ? ' / 更新: ' + new Date(s.updatedAt).toLocaleString('ja-JP') : ''}</p>`;
    $$('#detail-body img[data-full]').forEach((img) => img.onclick = () => { const w = window.open(); if (w) w.document.write(`<img src="${img.src}" style="max-width:100%">`); });
    $('#btn-detail-map').disabled = !s.lat;
    const dlg = $('#dlg-detail');
    if (!dlg.open) dlg.showModal();
  }
  $('#btn-detail-edit').onclick = () => { $('#dlg-detail').close(); openForm(detailId); };
  $('#btn-detail-map').onclick = () => {
    const s = state.sites.find((x) => x.id === detailId);
    $('#dlg-detail').close();
    const [y, m] = s.date.split('-').map(Number);
    state.year = y; state.month = m;
    setView('map');
    renderMap(s.id);
  };

  // ---------- 登録フォーム ----------
  const form = $('#site-form');
  let pickMap, pickMarker, accCircle, formPhotos = [];
  function ensurePickMap() {
    if (pickMap) return;
    pickMap = L.map('pick-map').setView(DEFAULT_CENTER, 11);
    addBaseLayers(pickMap);
    pickMap.on('click', (e) => {
      stopLocate();
      setPickLocation(e.latlng.lat, e.latlng.lng, { reverse: true, force: true });
      locStatus('📍 地図で指定した位置', 'good');
    });
  }
  function locStatus(text, cls = '') {
    const el = $('#loc-status');
    el.textContent = text;
    el.className = 'loc-status ' + (cls || 'muted');
  }
  // acc: 測位精度(m)。指定時は精度の円を表示
  function setPickLocation(lat, lng, { reverse = false, force = false, acc = null } = {}) {
    form.lat.value = (+lat).toFixed(7);
    form.lng.value = (+lng).toFixed(7);
    if (!pickMarker) {
      pickMarker = L.marker([lat, lng], { draggable: true }).addTo(pickMap);
      pickMarker.on('dragstart', stopLocate);
      pickMarker.on('dragend', () => {
        const p = pickMarker.getLatLng();
        setPickLocation(p.lat, p.lng, { reverse: true, force: true });
        locStatus('📍 ピンで調整した位置', 'good');
      });
    } else pickMarker.setLatLng([lat, lng]);
    if (accCircle) { pickMap.removeLayer(accCircle); accCircle = null; }
    if (acc) accCircle = L.circle([lat, lng], { radius: acc, color: '#2e75b6', weight: 1, fillOpacity: 0.12 }).addTo(pickMap);
    if (reverse) reverseGeocode(lat, lng, force);
  }

  // ---- 高精度の現在地取得：数秒間測位を続け、最も精度の良い値を採用 ----
  let watchId = null, locTimer = null, best = null;
  function stopLocate() {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    clearTimeout(locTimer);
    watchId = null; locTimer = null;
    $('#btn-here').disabled = false;
  }
  function startLocate() {
    stopLocate();
    if (!navigator.geolocation) { locStatus('この端末では現在地を取得できません', 'warn'); return; }
    best = null;
    $('#btn-here').disabled = true;
    locStatus('📡 現在地を測位中…');
    const finish = () => {
      stopLocate();
      if (!best) { locStatus('現在地を取得できませんでした。地図をタップして指定してください', 'warn'); return; }
      const a = Math.round(best.acc);
      if (a <= 30) locStatus(`📍 現在地（精度 ±${a}m）`, 'good');
      else locStatus(`📍 現在地（精度 ±${a}m・やや粗い）ズレていれば地図で修正してください`, 'warn');
      reverseGeocode(best.lat, best.lng, false);
    };
    watchId = navigator.geolocation.watchPosition(
      (p) => {
        const { latitude: lat, longitude: lng, accuracy: acc } = p.coords;
        if (!best || acc < best.acc) {
          const first = !best;
          best = { lat, lng, acc };
          setPickLocation(lat, lng, { acc });
          const z = acc <= 30 ? 18 : acc <= 100 ? 17 : 15;
          if (first) pickMap.setView([lat, lng], z); else pickMap.panTo([lat, lng]);
        }
        locStatus(`📡 測位中… 精度 ±${Math.round(best.acc)}m`);
        if (best.acc <= 10) finish(); // 十分な精度になったら終了
      },
      (err) => {
        if (best) return finish();
        stopLocate();
        locStatus(err.code === 1 ? '位置情報の利用が許可されていません（端末の設定を確認してください）' : '現在地を取得できませんでした。地図をタップして指定してください', 'warn');
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }
    );
    locTimer = setTimeout(finish, 12000); // 最長12秒で確定
  }
  $('#btn-here').onclick = startLocate;
  $('#dlg-form').addEventListener('close', stopLocate);

  function lastLocation() {
    const withLoc = [...state.sites].filter((s) => s.lat).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return withLoc[0] ? [+withLoc[0].lat, +withLoc[0].lng] : DEFAULT_CENTER;
  }
  // 過去の入力から候補を作る
  const recentFirst = () => [...state.sites].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const uniq = (arr) => [...new Set(arr.filter(Boolean))];
  function fillSuggestions() {
    const opt = (v) => `<option value="${esc(v)}">`;
    const rs = recentFirst();
    $('#name-list').innerHTML = uniq(rs.map((s) => s.name)).slice(0, 50).map(opt).join('');
    $('#client-list').innerHTML = uniq(rs.map((s) => s.client)).slice(0, 30).map(opt).join('');
    const used = uniq(rs.map((s) => s.category));
    const cats = uniq([...used, '設備', '電気', '空調', '給排水', '点検', '修理']).slice(0, 8);
    $('#category-list').innerHTML = cats.map(opt).join('');
    $('#category-chips').innerHTML = cats.map((c) => `<button type="button" data-cat="${esc(c)}">${esc(c)}</button>`).join('');
    syncChips();
  }
  function syncChips() {
    $$('#category-chips button').forEach((b) => b.classList.toggle('on', b.dataset.cat === form.category.value.trim()));
  }
  $('#category-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    form.category.value = form.category.value.trim() === b.dataset.cat ? '' : b.dataset.cat;
    syncChips();
  });
  form.category.addEventListener('input', syncChips);

  // 過去の現場名を選ぶと、お客様・区分・住所・位置をコピー（同じ現場への再訪がワンタップ）
  form.name.addEventListener('change', () => {
    if (form.id.value) return;
    const prev = recentFirst().find((s) => s.name === form.name.value.trim());
    if (!prev) return;
    if (!form.client.value) form.client.value = prev.client || '';
    if (!form.category.value) { form.category.value = prev.category || ''; syncChips(); }
    if (prev.lat) {
      stopLocate();
      form.address.value = prev.address || '';
      setPickLocation(prev.lat, prev.lng);
      pickMap.setView([prev.lat, prev.lng], 18);
      locStatus('📍 前回登録した位置を使用', 'good');
    }
  });

  function openForm(id) {
    form.reset();
    stopLocate();
    formPhotos = [];
    fillSuggestions();
    const s = id ? state.sites.find((x) => x.id === id) : null;
    $('#form-title').textContent = s ? '現場を編集' : '現場を追加';
    $('#btn-delete').hidden = !s;
    let autoLocate = false;
    if (s) {
      ['id', 'name', 'date', 'endDate', 'client', 'category', 'address', 'members', 'memo', 'lat', 'lng'].forEach((k) => form[k].value = s[k] ?? '');
      form.rating.value = s.rating || 0;
      formPhotos = [...(s.photos || [])];
      syncChips();
      $('#more-fields').open = !!(s.endDate || s.members || +s.rating);
      locStatus(s.lat ? '📍 登録済みの位置' : '位置未設定', s.lat ? 'good' : '');
    } else {
      form.id.value = '';
      $('#more-fields').open = false;
      const t = todayStr();
      // 今月を表示中なら今日の日付＋現在地を自動取得（現場でそのまま登録できる）
      autoLocate = t.startsWith(curKey());
      form.date.value = autoLocate ? t : `${curKey()}-01`;
      locStatus('位置未設定（「📍 現在地」または地図をタップ）');
    }
    renderPhotoPreview();
    $('#dlg-form').showModal();
    ensurePickMap();
    setTimeout(() => {
      pickMap.invalidateSize();
      if (pickMarker) { pickMap.removeLayer(pickMarker); pickMarker = null; }
      if (accCircle) { pickMap.removeLayer(accCircle); accCircle = null; }
      if (s && s.lat) { setPickLocation(s.lat, s.lng); pickMap.setView([s.lat, s.lng], 17); }
      else pickMap.setView(lastLocation(), 11);
      if (autoLocate) startLocate();
    }, 50);
  }
  $('#btn-add').onclick = () => openForm(null);

  // 住所検索：国土地理院の住所検索（日本の住所に強い）→ 見つからなければ OpenStreetMap
  $('#btn-geocode').onclick = async () => {
    const q = form.address.value.trim();
    if (!q) { locStatus('住所を入力してください', 'warn'); return; }
    stopLocate();
    locStatus('🔎 住所を検索中…');
    let hit = null;
    try {
      const r = await fetch(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q)}`);
      const j = await r.json();
      if (j && j.length) hit = { lat: j[0].geometry.coordinates[1], lng: j[0].geometry.coordinates[0], label: j[0].properties.title };
    } catch { /* 次へ */ }
    if (!hit) {
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=jp&accept-language=ja&q=${encodeURIComponent(q)}`);
        const j = await r.json();
        if (j.length) hit = { lat: +j[0].lat, lng: +j[0].lon, label: j[0].display_name };
      } catch { /* オフライン */ }
    }
    if (!hit) { locStatus('見つかりませんでした。地図をタップして指定してください', 'warn'); return; }
    setPickLocation(hit.lat, hit.lng);
    pickMap.setView([hit.lat, hit.lng], 18);
    locStatus(`📍 住所から設定：${hit.label}（建物の位置がズレていればタップで修正）`, 'good');
  };

  // 位置から住所を自動入力（force: 既に入力済みでも上書き）
  let revSeq = 0;
  async function reverseGeocode(lat, lng, force) {
    if (!force && form.address.value.trim()) return;
    const seq = ++revSeq;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&accept-language=ja&lat=${lat}&lon=${lng}`);
      const j = await r.json();
      if (seq !== revSeq || !j || !j.address) return;
      if (!force && form.address.value.trim()) return;
      const a = j.address;
      const parts = [a.province || a.state, a.city, a.county, a.town || a.village, a.city_district, a.suburb || a.quarter, a.neighbourhood, a.house_number]
        .filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i);
      form.address.value = parts.length ? parts.join('') : (j.display_name || '');
    } catch { /* オフライン時は無視 */ }
  }

  // 写真（縮小して保存）
  function resizeImage(file, maxSize = 1280, quality = 0.8) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        let { width: w, height: h } = img;
        const scale = Math.min(1, maxSize / Math.max(w, h));
        w = Math.round(w * scale); h = Math.round(h * scale);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = url;
    });
  }
  $('#photo-input').addEventListener('change', async (e) => {
    for (const f of e.target.files) {
      try { formPhotos.push(await resizeImage(f)); } catch { /* 読めない画像は無視 */ }
    }
    e.target.value = '';
    renderPhotoPreview();
  });
  function renderPhotoPreview() {
    $('#photo-preview').innerHTML = formPhotos.map((p, i) => `<div class="photo"><img src="${p}" alt=""><button type="button" data-rm="${i}">✕</button></div>`).join('');
    $$('#photo-preview [data-rm]').forEach((b) => b.onclick = () => { formPhotos.splice(+b.dataset.rm, 1); renderPhotoPreview(); });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!form.date.value) return;
    // 現場名が空なら住所（なければ日付）で保存
    if (!form.name.value.trim()) form.name.value = form.address.value.trim() || `現場 ${fmtDate(form.date.value)}`;
    const existing = form.id.value ? state.sites.find((x) => x.id === form.id.value) : null;
    const t = Date.now();
    const site = {
      id: form.id.value || uid(),
      name: form.name.value.trim(),
      date: form.date.value,
      endDate: form.endDate.value && form.endDate.value > form.date.value ? form.endDate.value : '',
      client: form.client.value.trim(),
      category: form.category.value.trim(),
      address: form.address.value.trim(),
      lat: form.lat.value ? +form.lat.value : null,
      lng: form.lng.value ? +form.lng.value : null,
      members: form.members.value.trim(),
      rating: +form.rating.value || 0,
      memo: form.memo.value,
      photos: formPhotos,
      createdAt: existing ? existing.createdAt : t,
      updatedAt: t,
    };
    await dbPut('sites', site);
    state.sites = state.sites.filter((x) => x.id !== site.id).concat(site);
    queue({ action: 'putSite', site });
    $('#dlg-form').close();
    const [y, m] = site.date.split('-').map(Number);
    setMonth(y, m);
  });

  $('#btn-delete').onclick = async () => {
    const id = form.id.value;
    if (!id || !confirm('この現場を削除しますか？')) return;
    await dbDel('sites', id);
    state.sites = state.sites.filter((x) => x.id !== id);
    queue({ action: 'deleteSite', id });
    $('#dlg-form').close();
    render();
  };

  // ---------- メニュー: バックアップ ----------
  $('#btn-menu').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  document.addEventListener('click', (e) => { if (!e.target.closest('#menu')) $('#menu').hidden = true; });

  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('#btn-export').onclick = () => {
    const data = { app: 'miyatech-genba', version: 1, exportedAt: new Date().toISOString(), sites: state.sites, notes: state.notes };
    download(`miyatech-genba-backup-${todayStr()}.json`, JSON.stringify(data), 'application/json');
    $('#menu').hidden = true;
  };
  $('#btn-export-csv').onclick = () => {
    const list = sitesInMonth(state.year, state.month);
    const cols = [['date', '開始日'], ['endDate', '終了日'], ['name', '現場名'], ['client', 'お客様'], ['category', '作業区分'], ['address', '住所'], ['lat', '緯度'], ['lng', '経度'], ['members', '同行者'], ['rating', '評価'], ['memo', 'メモ']];
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = '﻿' + [cols.map((c) => q(c[1])).join(','), ...list.map((s) => cols.map((c) => q(s[c[0]])).join(','))].join('\r\n');
    download(`現場一覧-${curKey()}.csv`, csv, 'text/csv');
    $('#menu').hidden = true;
  };
  $('#file-import').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    $('#menu').hidden = true;
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!Array.isArray(data.sites)) throw new Error('形式が違います');
      const replace = confirm(`${data.sites.length}件の現場を読み込みます。\n\nOK：今のデータを置き換える\nキャンセル：今のデータに追加（同じ現場は上書き）`);
      const valid = data.sites.filter((s) => s && s.id && s.name && s.date);
      if (replace) {
        const keep = new Set(valid.map((s) => s.id));
        for (const s of state.sites) if (!keep.has(s.id)) await outAdd({ action: 'deleteSite', id: s.id });
        await dbClear('sites'); await dbClear('notes');
      }
      for (const s of valid) { await dbPut('sites', s); await outAdd({ action: 'putSite', site: s }); }
      for (const [month, text] of Object.entries(data.notes || {})) { await dbPut('notes', { month, text }); await outAdd({ action: 'putNote', month, text }); }
      flush();
      await loadAll();
      render();
      alert('読み込みました');
    } catch (err) {
      alert('読み込みに失敗しました: ' + err.message);
    }
  });

  // ---------- 起動 ----------
  async function loadAll() {
    state.sites = await dbAll('sites');
    state.notes = {};
    (await dbAll('notes')).forEach((n) => { state.notes[n.month] = n.text; });
  }
  (async () => {
    db = await openDB();
    await loadAll();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    render();
    $('#sync-status').onclick = setupSync;
    $('#btn-sync-setup').onclick = () => { $('#menu').hidden = true; setupSync(); };
    pull();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pull(); });
    window.addEventListener('online', () => pull());
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  })();
})();
