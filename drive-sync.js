(function () {
  'use strict';

  const CFG = window.TA_CONFIG || {};
  const DB_NAME = CFG.DB_FILENAME || 'toxic-album-db.json';
  const BACKUP_PREFIX = CFG.BACKUP_PREFIX || 'toxic-album-backup-';
  const ATT_PREFIX = CFG.ATT_PREFIX || 'ta_att_';
  const SCOPES = 'openid email profile https://www.googleapis.com/auth/drive.appdata';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

  const K_CID = 'ta_oauth_client_id';
  const K_USER = 'ta_g_user';
  const K_TOK = 'ta_g_tok';

  const listeners = new Set();
  let tokenClient = null;
  let tokenClientId = '';
  let dbFileId = '';
  let accessToken = '';
  let tokenExp = 0;
  let user = null; // { sub, email, name, picture }
  let state = 'idle'; // idle | syncing | synced | dirty | offline | expired | error
  let lastError = '';
  let lastSyncedAt = 0;
  let saveTimer = null;
  let pendingJson = null;
  let syncInFlight = false;
  let onRemotePull = null;
  let onBeforeSwitch = null;

  // Restore user identity & short-lived session token (never persisted beyond session)
  try { user = JSON.parse(localStorage.getItem(K_USER) || 'null'); } catch (e) { user = null; }
  try {
    const t = JSON.parse(sessionStorage.getItem(K_TOK) || 'null');
    if (t && t.tok && t.exp > Date.now() + 30000) {
      accessToken = t.tok;
      tokenExp = t.exp;
      if (t.sub && user && user.sub !== t.sub) { accessToken = ''; tokenExp = 0; }
    }
  } catch (e) {}

  function emit() {
    const snap = getStatus();
    listeners.forEach(fn => { try { fn(snap); } catch (e) {} });
  }

  function getClientId() {
    const fromCfg = (CFG.GOOGLE_CLIENT_ID || '').trim();
    if (fromCfg) return fromCfg;
    try { return (localStorage.getItem(K_CID) || '').trim(); } catch (e) { return ''; }
  }

  function setCustomClientId(id) {
    const clean = (id || '').trim();
    try {
      if (clean) localStorage.setItem(K_CID, clean);
      else localStorage.removeItem(K_CID);
    } catch (e) {}
    tokenClient = null;
    tokenClientId = '';
    emit();
  }

  function isConfigured() { return !!getClientId(); }
  function isSignedIn() { return !!(user && user.sub); }
  function hasValidToken() { return !!(accessToken && tokenExp > Date.now() + 30000); }
  function isCloudReady() { return isSignedIn() && hasValidToken() && navigator.onLine !== false; }

  function storageKey() { return isSignedIn() ? 'ta_u_' + user.sub : 'ta'; }
  function metaKey() { return storageKey() + '_meta'; }

  function getMeta() {
    try {
      return Object.assign({ dirty: false, localUpdatedAt: 0, remoteModifiedTime: '', lastSyncedAt: 0, dbFileId: '' },
        JSON.parse(localStorage.getItem(metaKey()) || '{}'));
    } catch (e) {
      return { dirty: false, localUpdatedAt: 0, remoteModifiedTime: '', lastSyncedAt: 0, dbFileId: '' };
    }
  }

  function setMeta(patch) {
    const next = Object.assign(getMeta(), patch);
    try { localStorage.setItem(metaKey(), JSON.stringify(next)); } catch (e) {}
    if (next.lastSyncedAt) lastSyncedAt = next.lastSyncedAt;
    if (next.dbFileId) dbFileId = next.dbFileId;
    return next;
  }

  function getStatus() {
    const m = getMeta();
    return {
      configured: isConfigured(),
      hasCustomClientId: !!((() => { try { return localStorage.getItem(K_CID); } catch (e) { return ''; } })()),
      fromConfigFile: !!((CFG.GOOGLE_CLIENT_ID || '').trim()),
      signedIn: isSignedIn(),
      tokenValid: hasValidToken(),
      online: navigator.onLine !== false,
      user: user,
      state: state,
      dirty: !!m.dirty,
      lastSyncedAt: m.lastSyncedAt || lastSyncedAt || 0,
      error: lastError
    };
  }

  function setState(next, err) {
    state = next;
    lastError = err || '';
    emit();
  }

  function refreshDerivedState() {
    if (!isSignedIn()) { setState('idle'); return; }
    const m = getMeta();
    if (navigator.onLine === false) { setState('offline'); return; }
    if (!hasValidToken()) { setState('expired'); return; }
    setState(m.dirty ? 'dirty' : (m.lastSyncedAt ? 'synced' : 'idle'));
  }

  // Wait for Google Identity Services script to load
  function waitForGis(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (window.google && google.accounts && google.accounts.oauth2) return resolve();
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (window.google && google.accounts && google.accounts.oauth2) {
          clearInterval(iv);
          resolve();
        } else if (Date.now() - t0 > (timeoutMs || 10000)) {
          clearInterval(iv);
          reject(new Error('GIS_LOAD_FAILED'));
        }
      }, 100);
    });
  }

  async function ensureTokenClient() {
    const cid = getClientId();
    if (!cid) throw new Error('NO_CLIENT_ID');
    await waitForGis(12000);
    if (!tokenClient || tokenClientId !== cid) {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: cid,
        scope: SCOPES,
        callback: () => {}
      });
      tokenClientId = cid;
    }
    return tokenClient;
  }

  function requestToken(opts) {
    return new Promise(async (resolve, reject) => {
      try {
        const client = await ensureTokenClient();
        client.callback = (resp) => {
          if (!resp || resp.error) {
            const err = (resp && (resp.error_description || resp.error)) || 'AUTH_ERROR';
            return reject(new Error(err));
          }
          accessToken = resp.access_token;
          const expSec = Number(resp.expires_in) || 3500;
          tokenExp = Date.now() + expSec * 1000;
          try {
            sessionStorage.setItem(K_TOK, JSON.stringify({
              tok: accessToken,
              exp: tokenExp,
              sub: user ? user.sub : ''
            }));
          } catch (e) {}
          resolve(accessToken);
        };
        client.error_callback = (err) => {
          reject(new Error((err && (err.message || err.type)) || 'POPUP_CLOSED'));
        };
        client.requestAccessToken(Object.assign({ prompt: '' }, opts || {}));
      } catch (e) {
        reject(e);
      }
    });
  }

  async function fetchUserInfo(tok) {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: 'Bearer ' + tok }
    });
    if (!res.ok) throw new Error('USERINFO_' + res.status);
    const info = await res.json();
    return {
      sub: String(info.sub || info.email || ''),
      email: String(info.email || ''),
      name: String(info.name || info.email || ''),
      picture: String(info.picture || '')
    };
  }

  async function apiFetch(url, options) {
    if (!hasValidToken()) {
      setState('expired');
      throw new Error('TOKEN_EXPIRED');
    }
    const headers = Object.assign({}, (options && options.headers) || {}, {
      Authorization: 'Bearer ' + accessToken
    });
    const res = await fetch(url, Object.assign({}, options, { headers }));
    if (res.status === 401) {
      accessToken = '';
      tokenExp = 0;
      try { sessionStorage.removeItem(K_TOK); } catch (e) {}
      setState('expired');
      throw new Error('TOKEN_EXPIRED');
    }
    if (!res.ok) {
      let msg = 'DRIVE_' + res.status;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch (e) {}
      throw new Error(msg);
    }
    return res;
  }

  function escapeQuery(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  async function findFileByName(name) {
    const q = encodeURIComponent("name='" + escapeQuery(name) + "' and trashed=false");
    const fields = encodeURIComponent('files(id,name,modifiedTime,size,mimeType)');
    const res = await apiFetch(API + '/files?spaces=appDataFolder&q=' + q + '&fields=' + fields + '&pageSize=5&orderBy=modifiedTime desc');
    const data = await res.json();
    return (data.files && data.files[0]) || null;
  }

  async function listFiles(prefix, pageSize) {
    const parts = ['trashed=false'];
    if (prefix) parts.push("name contains '" + escapeQuery(prefix) + "'");
    const q = encodeURIComponent(parts.join(' and '));
    const fields = encodeURIComponent('nextPageToken,files(id,name,modifiedTime,size,mimeType)');
    let url = API + '/files?spaces=appDataFolder&q=' + q + '&fields=' + fields + '&pageSize=' + (pageSize || 100) + '&orderBy=modifiedTime desc';
    const out = [];
    let token = '';
    do {
      const res = await apiFetch(token ? url + '&pageToken=' + encodeURIComponent(token) : url);
      const data = await res.json();
      if (Array.isArray(data.files)) out.push(...data.files);
      token = data.nextPageToken || '';
    } while (token && out.length < 2000);
    return out;
  }

  async function uploadMultipart(fileId, meta, contentBlob) {
    const boundary = 'ta_bnd_' + Math.random().toString(36).slice(2) + Date.now();
    const headerPart =
      '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(meta) + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: ' + (contentBlob.type || 'application/octet-stream') + '\r\n\r\n';
    const footerPart = '\r\n--' + boundary + '--';
    const body = new Blob([headerPart, contentBlob, footerPart], {
      type: 'multipart/related; boundary=' + boundary
    });
    const url = fileId
      ? UPLOAD + '/files/' + encodeURIComponent(fileId) + '?uploadType=multipart&fields=id,name,modifiedTime,size'
      : UPLOAD + '/files?uploadType=multipart&fields=id,name,modifiedTime,size';
    const res = await apiFetch(url, {
      method: fileId ? 'PATCH' : 'POST',
      body
    });
    return await res.json();
  }

  async function readFileText(fileId) {
    const res = await apiFetch(API + '/files/' + encodeURIComponent(fileId) + '?alt=media');
    return await res.text();
  }

  async function readFileBase64(fileId) {
    const res = await apiFetch(API + '/files/' + encodeURIComponent(fileId) + '?alt=media');
    const blob = await res.blob();
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const s = String(fr.result || '');
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }

  function b64ToBlob(b64, mime) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'application/octet-stream' });
  }

  async function pushDbNow(jsonStr) {
    if (!isSignedIn()) return false;
    if (navigator.onLine === false) { setState('offline'); return false; }
    if (!hasValidToken()) { setState('expired'); return false; }
    if (syncInFlight) { pendingJson = jsonStr; return false; }
    syncInFlight = true;
    setState('syncing');
    try {
      const m = getMeta();
      let fid = dbFileId || m.dbFileId || '';
      if (!fid) {
        const found = await findFileByName(DB_NAME);
        if (found) fid = found.id;
      }
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const meta = fid ? { name: DB_NAME } : { name: DB_NAME, parents: ['appDataFolder'], mimeType: 'application/json' };
      const saved = await uploadMultipart(fid, meta, blob);
      dbFileId = saved.id;
      setMeta({
        dirty: false,
        dbFileId: saved.id,
        remoteModifiedTime: saved.modifiedTime || '',
        lastSyncedAt: Date.now()
      });
      setState('synced');
      return true;
    } catch (e) {
      if (e && e.message === 'TOKEN_EXPIRED') setState('expired');
      else if (navigator.onLine === false) setState('offline');
      else setState('error', (e && e.message) || 'SYNC_FAILED');
      return false;
    } finally {
      syncInFlight = false;
      if (pendingJson !== null && isCloudReady()) {
        const next = pendingJson;
        pendingJson = null;
        pushDbNow(next);
      }
    }
  }

  function loadLocalCache(key) {
    try {
      const raw = localStorage.getItem(key || storageKey());
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveLocalCache(jsonStr) {
    try {
      localStorage.setItem(storageKey(), jsonStr);
      return true;
    } catch (e) {
      return false;
    }
  }

  function queueSave(jsonStr) {
    const okLocal = saveLocalCache(jsonStr);
    if (!isSignedIn()) return okLocal;
    setMeta({ dirty: true, localUpdatedAt: Date.now() });
    pendingJson = jsonStr;
    if (navigator.onLine === false) { setState('offline'); return okLocal; }
    if (!hasValidToken()) { setState('expired'); return okLocal; }
    setState('syncing');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const toPush = pendingJson;
      pendingJson = null;
      if (toPush !== null) pushDbNow(toPush);
    }, 1200);
    return okLocal;
  }

  async function pullAndReconcile(opts) {
    opts = opts || {};
    if (!isSignedIn()) return { status: 'guest' };
    if (navigator.onLine === false) { setState('offline'); return { status: 'offline' }; }
    if (!hasValidToken()) { setState('expired'); return { status: 'expired' }; }
    setState('syncing');
    try {
      const found = await findFileByName(DB_NAME);
      const m = getMeta();
      const localObj = loadLocalCache();
      const hasLocalPeople = localObj && Array.isArray(localObj.people) && localObj.people.length > 0;

      if (!found) {
        dbFileId = '';
        if (localObj) {
          const ok = await pushDbNow(JSON.stringify(localObj));
          return { status: ok ? 'pushed' : 'error' };
        }
        setMeta({ dirty: false, dbFileId: '', lastSyncedAt: Date.now() });
        setState('synced');
        return { status: 'empty' };
      }

      dbFileId = found.id;
      const remoteMod = found.modifiedTime || '';
      const remoteRaw = await readFileText(found.id);
      let remoteObj = null;
      try { remoteObj = JSON.parse(remoteRaw); } catch (e) { remoteObj = null; }
      if (!remoteObj || typeof remoteObj !== 'object') {
        throw new Error('CORRUPT_REMOTE_DB');
      }

      const remoteChanged = !m.remoteModifiedTime || remoteMod !== m.remoteModifiedTime;

      if (m.dirty && hasLocalPeople && remoteChanged && opts.onConflict) {
        const choice = await opts.onConflict({ localObj, remoteObj, remoteMod, meta: m });
        if (choice === 'local') {
          await pushDbNow(JSON.stringify(localObj));
          return { status: 'conflict_local' };
        } else if (choice === 'merge') {
          const merged = mergeDb(remoteObj, localObj);
          const mergedStr = JSON.stringify(merged);
          saveLocalCache(mergedStr);
          if (onRemotePull) onRemotePull(merged);
          await pushDbNow(mergedStr);
          return { status: 'conflict_merge', data: merged };
        }
        // fall through to 'remote'
      } else if (m.dirty && !remoteChanged && localObj) {
        await pushDbNow(JSON.stringify(localObj));
        return { status: 'pushed' };
      } else if (m.dirty && localObj && !opts.forcePull && !remoteChanged) {
        await pushDbNow(JSON.stringify(localObj));
        return { status: 'pushed' };
      }

      const str = JSON.stringify(remoteObj);
      saveLocalCache(str);
      setMeta({
        dirty: false,
        dbFileId: found.id,
        remoteModifiedTime: remoteMod,
        lastSyncedAt: Date.now()
      });
      if (onRemotePull) onRemotePull(remoteObj);
      setState('synced');
      return { status: 'pulled', data: remoteObj };
    } catch (e) {
      if (e && e.message === 'TOKEN_EXPIRED') setState('expired');
      else if (navigator.onLine === false) setState('offline');
      else setState('error', (e && e.message) || 'SYNC_FAILED');
      return { status: 'error', error: e };
    }
  }

  function mergeDb(remoteObj, localObj) {
    const out = Object.assign({}, remoteObj);
    const rp = Array.isArray(remoteObj.people) ? remoteObj.people : [];
    const lp = Array.isArray(localObj.people) ? localObj.people : [];
    const map = new Map();
    rp.forEach(p => { if (p && p.id) map.set(p.id, p); });
    lp.forEach(p => { if (p && p.id && !map.has(p.id)) map.set(p.id, p); });
    out.people = Array.from(map.values());
    // Keep whichever profile has more filled values if remote profile is empty
    const hasProf = o => o && Object.values(o).some(v => v && (typeof v !== 'object' || Object.keys(v).length > 0));
    if (!hasProf(out.profile) && hasProf(localObj.profile)) out.profile = localObj.profile;
    out.glog = (remoteObj.glog || []).concat(
      (localObj.glog || []).filter(x => !(remoteObj.glog || []).some(y => y.ts === x.ts && y.k === x.k))
    );
    out.custom = Object.assign({}, localObj.custom || {}, remoteObj.custom || {});
    out.tc = {
      en: Object.assign({}, (localObj.tc && localObj.tc.en) || {}, (remoteObj.tc && remoteObj.tc.en) || {}),
      ar: Object.assign({}, (localObj.tc && localObj.tc.ar) || {}, (remoteObj.tc && remoteObj.tc.ar) || {})
    };
    return out;
  }

  async function signIn(opts) {
    opts = opts || {};
    const promptMode = opts.chooseAccount ? 'select_account' : '';
    const loginHint = (!opts.chooseAccount && user && user.email) ? user.email : undefined;
    setState('syncing');
    try {
      const prevSub = user ? user.sub : '';
      const tok = await requestToken({
        prompt: promptMode,
        hint: loginHint
      });
      const info = await fetchUserInfo(tok);
      const switching = prevSub && prevSub !== info.sub;

      // Keep local guest data reference before switching user context
      let guestRaw = null;
      if (!prevSub) {
        try { guestRaw = localStorage.getItem('ta'); } catch (e) {}
      }

      if (switching && onBeforeSwitch) onBeforeSwitch();

      user = info;
      dbFileId = '';
      try {
        localStorage.setItem(K_USER, JSON.stringify(user));
        sessionStorage.setItem(K_TOK, JSON.stringify({ tok: accessToken, exp: tokenExp, sub: user.sub }));
      } catch (e) {}

      // If coming from guest mode with real local data and this user has no local cache yet
      const userHasLocal = !!loadLocalCache();
      let guestObj = null;
      if (guestRaw) {
        try {
          const parsed = JSON.parse(guestRaw);
          if (parsed && Array.isArray(parsed.people) && parsed.people.length > 0) guestObj = parsed;
        } catch (e) {}
      }

      const foundRemote = await findFileByName(DB_NAME);
      if (!prevSub && guestObj && !userHasLocal && opts.onFirstSignInWithLocal) {
        let remoteObj = null;
        if (foundRemote) {
          try { remoteObj = JSON.parse(await readFileText(foundRemote.id)); } catch (e) {}
        }
        const decision = await opts.onFirstSignInWithLocal({ guestObj, remoteObj, user });
        if (decision === 'upload') {
          const str = JSON.stringify(guestObj);
          saveLocalCache(str);
          if (onRemotePull) onRemotePull(guestObj);
          await pushDbNow(str);
          try { localStorage.removeItem('ta'); } catch (e) {}
          return { ok: true, user, action: 'uploaded_guest' };
        } else if (decision === 'merge' && remoteObj) {
          const merged = mergeDb(remoteObj, guestObj);
          const str = JSON.stringify(merged);
          saveLocalCache(str);
          if (onRemotePull) onRemotePull(merged);
          await pushDbNow(str);
          try { localStorage.removeItem('ta'); } catch (e) {}
          return { ok: true, user, action: 'merged_guest' };
        }
      }

      await pullAndReconcile({ onConflict: opts.onConflict });
      return { ok: true, user, switched: switching };
    } catch (e) {
      const msg = (e && e.message) || 'SIGNIN_FAILED';
      if (msg === 'NO_CLIENT_ID') setState('idle', msg);
      else refreshDerivedState();
      throw e;
    }
  }

  async function reconnect() {
    if (!isSignedIn()) return signIn({});
    return signIn({ chooseAccount: false });
  }

  async function signOut(opts) {
    opts = opts || {};
    clearTimeout(saveTimer);
    pendingJson = null;
    const tok = accessToken;
    const oldKey = storageKey();
    const oldMeta = metaKey();
    accessToken = '';
    tokenExp = 0;
    dbFileId = '';
    try { sessionStorage.removeItem(K_TOK); } catch (e) {}
    if (opts.clearLocalCache && oldKey !== 'ta') {
      try { localStorage.removeItem(oldKey); localStorage.removeItem(oldMeta); } catch (e) {}
    }
    user = null;
    try { localStorage.removeItem(K_USER); } catch (e) {}
    if (tok && window.google && google.accounts && google.accounts.oauth2) {
      try { google.accounts.oauth2.revoke(tok, () => {}); } catch (e) {}
    }
    if (onBeforeSwitch) onBeforeSwitch();
    setState('idle');
    const guest = loadLocalCache('ta') || {};
    if (onRemotePull) onRemotePull(guest);
    return true;
  }

  async function saveAttachment(name, mime, b64) {
    const safe = String(name || 'file').replace(/[^\w.\-]/g, '_').slice(0, 60);
    const fname = ATT_PREFIX + Date.now() + '_' + safe;
    const blob = b64ToBlob(b64, mime);
    const res = await uploadMultipart('', {
      name: fname,
      parents: ['appDataFolder'],
      mimeType: mime || 'application/octet-stream'
    }, blob);
    return res.id;
  }

  async function getAttachment(fid) {
    return await readFileBase64(fid);
  }

  async function deleteAttachment(fid) {
    await apiFetch(API + '/files/' + encodeURIComponent(fid), { method: 'DELETE' });
    return true;
  }

  async function saveBackup(jsonStr) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = BACKUP_PREFIX + stamp + '.json';
    const res = await uploadMultipart('', {
      name,
      parents: ['appDataFolder'],
      mimeType: 'application/json'
    }, new Blob([jsonStr], { type: 'application/json' }));
    return res.name || name;
  }

  async function listBackups() {
    const files = await listFiles(BACKUP_PREFIX, 30);
    return files;
  }

  async function deleteAllCloudData() {
    const files = await listFiles('', 100);
    for (const f of files) {
      try { await apiFetch(API + '/files/' + encodeURIComponent(f.id), { method: 'DELETE' }); } catch (e) {}
    }
    dbFileId = '';
    setMeta({ dirty: false, dbFileId: '', remoteModifiedTime: '', lastSyncedAt: 0 });
    setState('synced');
    return files.length;
  }

  // Listen to online/offline events to auto-flush pending saves
  window.addEventListener('online', () => {
    refreshDerivedState();
    if (isCloudReady() && getMeta().dirty) {
      const cached = loadLocalCache();
      if (cached) pushDbNow(JSON.stringify(cached));
    }
  });
  window.addEventListener('offline', () => {
    if (isSignedIn()) setState('offline');
  });

  window.DriveSync = {
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    setHandlers(h) {
      if (h && h.onRemotePull) onRemotePull = h.onRemotePull;
      if (h && h.onBeforeSwitch) onBeforeSwitch = h.onBeforeSwitch;
    },
    getClientId,
    setCustomClientId,
    isConfigured,
    isSignedIn,
    hasValidToken,
    isCloudReady,
    getStatus,
    storageKey,
    loadLocalCache,
    queueSave,
    pushNow: (jsonStr) => pushDbNow(jsonStr),
    syncNow: (opts) => pullAndReconcile(opts),
    signIn,
    reconnect,
    signOut,
    saveAttachment,
    getAttachment,
    deleteAttachment,
    saveBackup,
    listBackups,
    readFileText,
    deleteAllCloudData,
    refreshState: refreshDerivedState
  };

  refreshDerivedState();
})();
