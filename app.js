/**
 * AI 비서실 대시보드 (GitHub Pages 정적 웹앱).
 *
 * - 세션 토큰은 sessionStorage 에만 둡니다. (탭을 닫으면 사라짐)
 * - 401 이 오면 즉시 로그아웃 화면으로 돌아갑니다.
 * - 비밀값은 이 파일에도, config.js 에도 없습니다.
 *
 * 탭 1 비서실 지시 : 대상 선택 → 1회 질문, 25초 폴링, 화면에 띄운 즉시 ack
 * 탭 2 에이전트 채팅방 : 28초 피드 동기화, 말풍선 대화, 정리·되돌리기는 화면에서만
 * 탭 3 지난 대화 : 피드로 받은 모든 항목을 이 브라우저 localStorage 에 id 기준으로
 *                 병합 보관. 서버(/tmp)가 비워지거나 '정리'를 눌러도 여기서는 계속
 *                 볼 수 있습니다. 로그인 전에도 열립니다.
 */
(() => {
  'use strict';

  const CFG = Object.assign({ GOOGLE_CLIENT_ID: '', RELAY_URL: '' }, window.AI_OFFICE_CONFIG || {});
  const RELAY = String(CFG.RELAY_URL || '').trim().replace(/\/+$/, '');
  const CLIENT_ID = String(CFG.GOOGLE_CLIENT_ID || '').trim();

  const SESSION_KEY = 'ai_office_session';
  const TURNS_KEY = 'ai_office_meeting_turns';
  const MODE_KEY = 'ai_office_mode';
  const HIDDEN_KEY = 'ai_office_hidden_ids';
  const HISTORY_KEY = 'ai_office_history_v1';
  const HISTORY_AUTO_KEY = 'ai_office_history_auto_v1';

  const POLL_OFFICE_MS = 25000;
  const POLL_CHAT_MS = 28000;
  const TURN_CHOICES = [3, 6, 9];
  const HEADER_RE = /^\[자동 회의\s+\d+\s*\/\s*\d+\]\s*/;
  const SOURCES = ['web', 'agent-room', 'pickle', 'gemini'];

  // localStorage 는 5MB 안팎이라 오래된 것부터 잘라 넣습니다. 잘린 뒤에도
  // 서버가 살아 있는 동안 들어온 최근 기록은 그대로 남습니다.
  const HISTORY_MAX = 1500;
  const HISTORY_TEXT_MAX = 8000;
  const HISTORY_TITLE_MAX = 90;
  const HISTORY_PREVIEW_MAX = 110;

  const NOTE_DEFAULT = '이 기기 브라우저에만 보관돼요. 로그인하지 않아도 언제든 다시 볼 수 있습니다.';
  const NOTE_AUTO_OFF = '자동 보관이 꺼져 있어 새 대화를 저장하지 않아요. 이미 보관된 기록은 그대로 있어요.';
  const NOTE_BLOCKED = '이 브라우저에서는 저장 공간을 쓸 수 없어 자동 보관이 안 돼요. (시크릿 모드 등)';

  const $ = (id) => document.getElementById(id);

  const state = {
    session: null,
    items: [],
    hidden: new Set(),
    mode: 'single',
    turns: 4,
    activeTab: 'office',
    timer: null,
    busy: false,
    acking: new Set(),
    // 지난 대화 보관소
    archive: [],
    clearedIds: new Set(),
    archiveClearedAt: '',
    historyOn: true,
    historyGroups: [],
    historyQuery: '',
    historyNote: '',
    openGroups: new Set(),
    googleReady: false,
  };

  class AuthError extends Error {}

  // ------------------------------------------------------------------
  // 저장소 도우미 (sessionStorage 전용)
  // ------------------------------------------------------------------
  function readSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw);
      if (!value || !value.token) return null;
      if (value.expires_at && Date.parse(value.expires_at) <= Date.now()) return null;
      return value;
    } catch (_) {
      return null;
    }
  }

  function writeSession(value) {
    if (value) sessionStorage.setItem(SESSION_KEY, JSON.stringify(value));
    else sessionStorage.removeItem(SESSION_KEY);
  }

  function readHidden() {
    try {
      const raw = sessionStorage.getItem(HIDDEN_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(list) ? list : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveHidden() {
    sessionStorage.setItem(HIDDEN_KEY, JSON.stringify([...state.hidden]));
  }

  // ------------------------------------------------------------------
  // 지난 대화 보관소 (localStorage)
  // ------------------------------------------------------------------
  function historyStore() {
    try {
      const store = window.localStorage;
      return store || null;
    } catch (_) {
      return null;
    }
  }

  function clip(text, max) {
    const value = String(text == null ? '' : text);
    if (value.length <= max) return value;
    return value.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
  }

  function timeOf(iso) {
    const value = Date.parse(String(iso || ''));
    return Number.isNaN(value) ? 0 : value;
  }

  /** 피드·응답에서 온 항목 하나를 보관용 모양으로 정리한다. */
  function sanitizeHistoryItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return null;

    const turnRaw = Number(raw.turn_index);
    const maxRaw = Number(raw.max_turns);
    const turn = Number.isFinite(turnRaw) && turnRaw >= 1 ? Math.trunc(turnRaw) : 1;
    const maxTurns = Number.isFinite(maxRaw) && maxRaw >= turn ? Math.trunc(maxRaw) : turn;

    return {
      id,
      message: clip(raw.message, HISTORY_TEXT_MAX),
      source: SOURCES.indexOf(raw.source) >= 0 ? raw.source : 'web',
      status: raw.status === 'done' ? 'done' : 'pending',
      reply: typeof raw.reply === 'string' ? clip(raw.reply, HISTORY_TEXT_MAX) : '',
      created_at: typeof raw.created_at === 'string' ? raw.created_at : '',
      replied_at: typeof raw.replied_at === 'string' ? raw.replied_at : '',
      meeting_id: typeof raw.meeting_id === 'string' ? raw.meeting_id : '',
      topic: clip(raw.topic, 200),
      turn_index: turn,
      max_turns: maxTurns,
    };
  }

  function sortByTime(items) {
    return items.slice().sort((a, b) => {
      const diff = timeOf(a.created_at) - timeOf(b.created_at);
      if (diff !== 0) return diff;
      return String(a.id).localeCompare(String(b.id));
    });
  }

  function readHistoryStore() {
    const store = historyStore();
    if (!store) return { items: [], clearedAt: '', clearedIds: [] };
    try {
      const raw = store.getItem(HISTORY_KEY);
      if (!raw) return { items: [], clearedAt: '', clearedIds: [] };
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.items)
          ? parsed.items
          : [];
      const clearedAt = parsed && typeof parsed.cleared_at === 'string' ? parsed.cleared_at : '';
      const clearedIds =
        parsed && Array.isArray(parsed.cleared_ids)
          ? parsed.cleared_ids.filter((id) => typeof id === 'string')
          : [];
      const items = list.map(sanitizeHistoryItem).filter(Boolean);
      return { items: sortByTime(items), clearedAt, clearedIds };
    } catch (_) {
      return { items: [], clearedAt: '', clearedIds: [] };
    }
  }

  function writeHistoryStore() {
    const store = historyStore();
    if (!store) {
      setHistoryNote(NOTE_BLOCKED);
      return false;
    }
    const payload = () =>
      JSON.stringify({
        v: 1,
        saved_at: new Date().toISOString(),
        cleared_at: state.archiveClearedAt || '',
        cleared_ids: [...state.clearedIds].slice(-2500),
        items: state.archive,
      });
    try {
      store.setItem(HISTORY_KEY, payload());
      return true;
    } catch (_) {
      /* 용량 초과: 오래된 기록부터 줄여 한 번 더 시도한다. */
      while (state.archive.length > 20) {
        state.archive = state.archive.slice(-Math.max(20, Math.floor(state.archive.length * 0.7)));
        try {
          store.setItem(HISTORY_KEY, payload());
          return true;
        } catch (__) {
          /* 계속 줄인다 */
        }
      }
      setHistoryNote('브라우저 저장 공간이 부족해 이번 기록은 저장하지 못했어요. "이 기기 기록 비우기"로 공간을 비워 주세요.');
      return false;
    }
  }

  function mergeHistoryItem(prev, next) {
    const merged = Object.assign({}, prev, next);
    // 답변이 한 번이라도 있으면 지우지 않는다.
    if (!next.reply && prev.reply) {
      merged.reply = prev.reply;
      merged.replied_at = prev.replied_at || '';
    }
    if (next.status !== 'done' && prev.status === 'done') merged.status = 'done';
    if (!next.topic && prev.topic) merged.topic = prev.topic;
    if (!next.created_at && prev.created_at) merged.created_at = prev.created_at;
    return merged;
  }

  function sameHistoryItem(a, b) {
    return (
      a.status === b.status &&
      a.reply === b.reply &&
      a.replied_at === b.replied_at &&
      a.message === b.message &&
      a.topic === b.topic &&
      a.created_at === b.created_at
    );
  }

  /**
   * 피드/응답 항목을 id 기준으로 병합해 localStorage 에 남긴다.
   * 서버가 빈 목록이나 최신 항목만 줘도 이미 보관된 기록은 지우지 않는다.
   */
  function archiveItems(incoming) {
    if (!state.historyOn || !Array.isArray(incoming) || !incoming.length) return false;
    if (!historyStore()) {
      setHistoryNote(NOTE_BLOCKED);
      return false;
    }

    const byId = new Map(state.archive.map((item) => [item.id, item]));
    let touched = false;

    for (const raw of incoming) {
      const item = sanitizeHistoryItem(raw);
      if (!item) continue;
      // '이 기기 기록 비우기'로 지운 항목은 같은 id 로 돌아와도 다시 채우지 않는다.
      if (state.clearedIds.has(item.id)) continue;

      const prev = byId.get(item.id);
      if (!prev) {
        byId.set(item.id, item);
        touched = true;
        continue;
      }
      const merged = mergeHistoryItem(prev, item);
      if (!sameHistoryItem(prev, merged)) {
        byId.set(item.id, merged);
        touched = true;
      }
    }

    if (!touched) return false;

    state.archive = sortByTime([...byId.values()]);
    if (state.archive.length > HISTORY_MAX) state.archive = state.archive.slice(-HISTORY_MAX);
    writeHistoryStore();
    return true;
  }

  function readHistoryAuto() {
    const store = historyStore();
    if (!store) return true;
    try {
      return store.getItem(HISTORY_AUTO_KEY) !== 'off';
    } catch (_) {
      return true;
    }
  }

  function writeHistoryAuto() {
    const store = historyStore();
    if (!store) return;
    try {
      store.setItem(HISTORY_AUTO_KEY, state.historyOn ? 'on' : 'off');
    } catch (_) {
      /* 저장 실패는 무시: 이번 탭에서는 설정대로 동작한다 */
    }
  }

  function afterArchiveChange() {
    state.historyGroups = buildHistoryGroups(state.archive);
    updateHistoryBadge();
    renderHistoryChrome();
    if (state.activeTab === 'history') renderHistory();
  }

  // ------------------------------------------------------------------
  // 지난 대화 묶기
  // ------------------------------------------------------------------
  function groupTopic(group) {
    const first = group.items[0];
    const base = String(first.topic || stripHeader(first.message) || '').replace(/\s+/g, ' ').trim();
    return clip(base, HISTORY_TITLE_MAX) || '제목 없는 대화';
  }

  function groupPreview(group) {
    const answered = group.items.filter((item) => item.reply);
    const last = answered[answered.length - 1];
    if (last) return clip(String(last.reply).replace(/\s+/g, ' ').trim(), HISTORY_PREVIEW_MAX);
    const lastAny = group.items[group.items.length - 1];
    if (lastAny.status !== 'done') return '답변을 기다리는 중이에요.';
    return clip(stripHeader(lastAny.message).replace(/\s+/g, ' ').trim(), HISTORY_PREVIEW_MAX);
  }

  function groupStatus(group) {
    const pending = group.items.some((item) => item.status !== 'done');
    if (group.kind === 'meeting') {
      return pending ? { text: '진행 중', cls: 'chip--wait' } : { text: '회의 마무리', cls: 'chip--done' };
    }
    return pending ? { text: '대기 중', cls: 'chip--wait' } : { text: '답변 완료', cls: 'chip--done' };
  }

  function groupSpeakers(group) {
    const seen = [];
    for (const item of group.items) {
      if (item.status !== 'done' || !item.reply) continue;
      const who = speakerOf(item.source);
      if (seen.indexOf(who.name) < 0) seen.push(who.name);
    }
    return seen;
  }

  function groupSearchText(group) {
    const parts = [group.topic, group.preview];
    if (group.kind === 'meeting') parts.push('자동 회의 회의');
    for (const item of group.items) {
      parts.push(
        item.topic,
        stripHeader(item.message),
        item.reply,
        speakerOf(item.source).name,
        historyDayLabel(item.created_at),
        timeLabel(item.created_at)
      );
    }
    return parts.join('\n').toLowerCase();
  }

  function buildHistoryGroups(items) {
    const groups = [];
    const meetings = new Map();

    for (const item of items) {
      if (item.meeting_id) {
        let group = meetings.get(item.meeting_id);
        if (!group) {
          group = { key: 'mtg:' + item.meeting_id, meeting_id: item.meeting_id, kind: 'meeting', items: [] };
          meetings.set(item.meeting_id, group);
          groups.push(group);
        }
        group.items.push(item);
      } else {
        groups.push({ key: 'itm:' + item.id, meeting_id: '', kind: 'single', items: [item] });
      }
    }

    for (const group of groups) {
      group.items = group.items.slice().sort((a, b) => {
        const diff = Number(a.turn_index || 1) - Number(b.turn_index || 1);
        return diff !== 0 ? diff : timeOf(a.created_at) - timeOf(b.created_at);
      });
      group.turns = group.items.length;
      group.max_turns = group.items.reduce((max, item) => Math.max(max, Number(item.max_turns || 1)), 1);
      group.first_at = group.items[0].created_at;
      group.last_at = group.items[group.items.length - 1].created_at;
      group.topic = groupTopic(group);
      group.preview = groupPreview(group);
      group.status = groupStatus(group);
      group.speakers = groupSpeakers(group);
      group.search = groupSearchText(group);
    }

    groups.sort((a, b) => timeOf(b.last_at) - timeOf(a.last_at));
    return groups;
  }

  // ------------------------------------------------------------------
  // API
  // ------------------------------------------------------------------
  async function api(path, options = {}) {
    const { method = 'GET', body = null, auth = true, timeoutMs = 45000 } = options;
    if (!RELAY) throw new Error('RELAY_URL 이 설정되지 않았습니다.');

    const headers = { Accept: 'application/json' };
    if (auth && state.session && state.session.token) {
      headers.Authorization = `Bearer ${state.session.token}`;
    }
    if (body !== null) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(RELAY + path, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
        mode: 'cors',
      });
    } catch (error) {
      const cold = error && error.name === 'AbortError';
      throw new Error(cold ? '서버 응답이 늦어요. 무료 서버가 잠들었다면 잠시 뒤 다시 시도해 주세요.' : '네트워크 연결을 확인해 주세요.');
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 && auth) {
      signOut('세션이 끝났어요. 다시 로그인해 주세요.');
      throw new AuthError('session expired');
    }
    if (!response.ok) {
      let detail = '';
      try {
        const payload = await response.json();
        detail = typeof payload.detail === 'string' ? payload.detail : '';
      } catch (_) {
        /* 본문이 JSON 이 아니면 상태 코드만 알린다 */
      }
      throw new Error(`요청 실패 (${response.status})${detail ? ': ' + detail : ''}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  // ------------------------------------------------------------------
  // 화면 전환 (탭은 로그인 전에도 보인다)
  // ------------------------------------------------------------------
  function renderView() {
    const loggedIn = Boolean(state.session);
    const tab = state.activeTab;
    const showLoginCard = !loggedIn && tab !== 'history';

    $('login-view').hidden = !showLoginCard;
    $('office-view').hidden = !(loggedIn || tab === 'history');
    $('panel-office').hidden = tab !== 'office';
    $('panel-chat').hidden = tab !== 'chat';
    $('panel-history').hidden = tab !== 'history';

    $('logout').hidden = !loggedIn;
    const shortcut = $('login-shortcut');
    if (shortcut) shortcut.hidden = loggedIn || tab !== 'history';
    $('whoami').textContent = loggedIn
      ? (state.session && state.session.email) || ''
      : tab === 'history'
        ? '로그인 전 · 이 기기 기록'
        : '';
  }

  function showLogin(note) {
    const noteEl = $('login-note');
    if (note) {
      noteEl.textContent = note;
      noteEl.hidden = false;
    } else {
      noteEl.hidden = true;
    }
    const configured = Boolean(RELAY && CLIENT_ID);
    $('setup-list').hidden = configured;
    $('login-slot').hidden = !configured;
    if (configured) initGoogleButton();
    renderView();
  }

  function showApp() {
    renderView();
    refresh({ first: true });
    startPolling();
  }

  function signOut(note) {
    stopPolling();
    state.session = null;
    writeSession(null);
    state.items = [];
    showLogin(note || '');
  }

  // ------------------------------------------------------------------
  // Google 로그인
  // ------------------------------------------------------------------
  function waitForGoogle(attempt = 0) {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      initGoogleButton();
      return;
    }
    if (attempt > 40) {
      const noteEl = $('login-note');
      noteEl.textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 새로고침하거나 광고 차단을 잠시 꺼 주세요.';
      noteEl.hidden = false;
      return;
    }
    setTimeout(() => waitForGoogle(attempt + 1), 250);
  }

  function initGoogleButton() {
    const slot = $('login-slot');
    if (!slot || !CLIENT_ID) return;
    if (!window.google || !window.google.accounts || !window.google.accounts.id) {
      waitForGoogle();
      return;
    }
    if (state.googleReady && slot.dataset.rendered === '1') return;
    slot.innerHTML = '';
    window.google.accounts.id.initialize({
      client_id: CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      ux_mode: 'popup',
    });
    window.google.accounts.id.renderButton(slot, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'signin_with',
      shape: 'pill',
      logo_alignment: 'left',
      width: 280,
    });
    slot.dataset.rendered = '1';
    state.googleReady = true;
  }

  async function onGoogleCredential(response) {
    const credential = response && response.credential;
    if (!credential) return;
    const noteEl = $('login-note');
    noteEl.textContent = '로그인 확인 중…';
    noteEl.hidden = false;
    try {
      const data = await api('/api/auth/google', { method: 'POST', body: { credential }, auth: false });
      state.session = {
        token: data.token,
        email: (data.user && data.user.email) || '',
        name: (data.user && data.user.name) || '',
        picture: (data.user && data.user.picture) || '',
        expires_at: data.expires_at || '',
      };
      writeSession(state.session);
      noteEl.hidden = true;
      showApp();
    } catch (error) {
      noteEl.textContent = error.message || '로그인에 실패했어요.';
      noteEl.hidden = false;
    }
  }

  // ------------------------------------------------------------------
  // 피드
  // ------------------------------------------------------------------
  async function refresh({ first = false } = {}) {
    if (!state.session || state.busy) return;
    state.busy = true;
    try {
      const data = await api('/api/agent-chat/feed?limit=200', { timeoutMs: first ? 60000 : 45000 });
      state.items = Array.isArray(data.items) ? data.items : [];

      // 서버가 빈 목록/최신 항목만 줘도 보관된 기록은 지우지 않는다.
      if (archiveItems(state.items)) afterArchiveChange();

      renderAll();
      ackRendered();
    } catch (error) {
      if (error instanceof AuthError) return;
      setStatus(error.message || '연결을 확인해 주세요.');
    } finally {
      state.busy = false;
    }
  }

  function ackRendered() {
    for (const item of state.items) {
      if (item.acked || state.acking.has(item.id)) continue;
      state.acking.add(item.id);
      api('/api/muse-chat/ack', { method: 'POST', body: { id: item.id } })
        .then(() => {
          item.acked = true;
        })
        .catch(() => {})
        .finally(() => state.acking.delete(item.id));
    }
  }

  // ------------------------------------------------------------------
  // 그리기
  // ------------------------------------------------------------------
  function speakerOf(source) {
    if (source === 'pickle') return { name: '피클 AI', tone: 'pickle', avatar: '🥒' };
    if (source === 'gemini') return { name: '제미나이', tone: 'gemini', avatar: '✨' };
    return { name: '메타 뮤즈', tone: 'muse', avatar: '🎼' };
  }

  function stripHeader(message) {
    return String(message || '').replace(HEADER_RE, '').trim();
  }

  function dateLabel(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    if (date.toDateString() === now.toDateString()) return '오늘';
    return `${date.getMonth() + 1}월 ${date.getDate()}일`;
  }

  function historyDayLabel(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    if (date.toDateString() === now.toDateString()) return '오늘';
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return '어제';
    if (date.getFullYear() !== now.getFullYear()) {
      return `${date.getFullYear()}년 ${date.getMonth() + 1}월 ${date.getDate()}일`;
    }
    return `${date.getMonth() + 1}월 ${date.getDate()}일`;
  }

  function timeLabel(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function bubble({ side, tone, name, avatar, text, badge, pending }) {
    const row = document.createElement('div');
    row.className = 'msg ' + (side === 'me' ? 'msg--me' : `msg--left msg--${tone || 'muse'}`);

    const avatarEl = document.createElement('div');
    avatarEl.className = 'avatar';
    avatarEl.textContent = avatar;
    avatarEl.setAttribute('aria-hidden', 'true');

    const wrap = document.createElement('div');
    wrap.className = 'bubble-wrap';

    const meta = document.createElement('div');
    meta.className = 'meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'name';
    nameEl.textContent = name;
    meta.appendChild(nameEl);
    if (badge) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'badge';
      badgeEl.textContent = badge;
      meta.appendChild(badgeEl);
    }

    const body = document.createElement('div');
    body.className = 'bubble';
    if (pending) body.classList.add('bubble--pending');
    body.textContent = text;

    wrap.appendChild(meta);
    wrap.appendChild(body);
    row.appendChild(avatarEl);
    row.appendChild(wrap);
    return row;
  }

  function relayBadge(item, who) {
    const row = document.createElement('div');
    row.className = 'relay';
    const done = item.status === 'done';
    row.textContent = `🤝 회의 ${item.turn_index}/${item.max_turns} · ${who.name}에게 ${done ? '전달함' : '전달 중'}`;
    return row;
  }

  /**
   * 항목 배열을 말풍선 대화로 그린다. (채팅방과 지난 대화가 같은 모양을 쓴다)
   */
  function appendConversation(container, items, { pendingHint = true } = {}) {
    let lastDay = '';
    for (const item of items) {
      const day = dateLabel(item.created_at);
      if (day && day !== lastDay) {
        const divider = document.createElement('div');
        divider.className = 'day';
        divider.textContent = day;
        container.appendChild(divider);
        lastDay = day;
      }

      const meeting = Boolean(item.meeting_id);
      const badge = meeting ? `회의 ${item.turn_index}/${item.max_turns}` : '';
      const turn = Number(item.turn_index || 1);

      if (turn <= 1) {
        container.appendChild(
          bubble({ side: 'me', name: '나', avatar: '🙋', text: stripHeader(item.message), badge })
        );
      } else {
        container.appendChild(relayBadge(item, speakerOf(item.source)));
      }

      if (item.status === 'done' && item.reply) {
        const who = speakerOf(item.source);
        container.appendChild(
          bubble({ side: 'left', tone: who.tone, name: who.name, avatar: who.avatar, text: item.reply, badge })
        );
        if (meeting && turn === Number(item.max_turns)) {
          const end = document.createElement('div');
          end.className = 'relay relay--end';
          end.textContent = `✅ 회의 ${turn}/${item.max_turns} 마무리`;
          container.appendChild(end);
        }
      }
    }

    const waiting = items.filter((item) => item.status !== 'done');
    if (pendingHint && waiting.length) {
      const latest = waiting[waiting.length - 1];
      const who = speakerOf(latest.source);
      container.appendChild(
        bubble({
          side: 'left',
          tone: who.tone,
          name: who.name,
          avatar: who.avatar,
          text: '답변을 준비하고 있어요…',
          pending: true,
        })
      );
    }
    return waiting.length;
  }

  function renderAll() {
    renderChat();
    renderOffice();
  }

  function renderChat() {
    const log = $('chat-log');
    if (!log) return;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;

    const visible = state.items.filter((item) => !(state.hidden.has(item.id) && item.status === 'done'));
    log.innerHTML = '';
    if (!visible.length) {
      const empty = document.createElement('p');
      empty.className = 'chat-empty';
      empty.textContent = '여기서 피클 AI, 메타 뮤즈, 제미나이가 이야기해요. 아래에 첫 질문을 남겨 보세요.';
      log.appendChild(empty);
      setStatus('새 소식이 없어요 · 28초마다 확인해요');
      return;
    }

    const waitingCount = appendConversation(log, visible);
    if (waitingCount) setStatus('다음 답변을 기다려요');
    else setStatus('새 소식이 없어요 · 28초마다 확인해요');

    if (nearBottom) log.scrollTop = log.scrollHeight;
  }

  function renderOffice() {
    const list = $('office-list');
    if (!list) return;
    const questions = state.items
      .filter((item) => Number(item.turn_index || 1) <= 1)
      .slice()
      .reverse()
      .slice(0, 15);

    list.innerHTML = '';
    if (!questions.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '아직 보낸 지시가 없어요.';
      list.appendChild(empty);
      return;
    }

    for (const item of questions) {
      const who = speakerOf(item.source);
      const li = document.createElement('li');
      li.className = 'office-item';

      const head = document.createElement('div');
      head.className = 'office-head';
      const target = document.createElement('span');
      target.className = `tag tag--${who.tone}`;
      target.textContent = who.name;
      const status = document.createElement('span');
      status.className = 'chip ' + (item.status === 'done' ? 'chip--done' : 'chip--wait');
      status.textContent = item.status === 'done' ? '답변 완료' : '대기 중';
      const time = document.createElement('span');
      time.className = 'stamp';
      time.textContent = dateLabel(item.created_at);
      head.appendChild(target);
      head.appendChild(status);
      head.appendChild(time);

      const question = document.createElement('p');
      question.className = 'office-question';
      question.textContent = stripHeader(item.message);

      li.appendChild(head);
      li.appendChild(question);

      if (item.status === 'done' && item.reply) {
        const answer = document.createElement('p');
        answer.className = 'office-answer';
        answer.textContent = item.reply;
        li.appendChild(answer);
      } else {
        const answer = document.createElement('p');
        answer.className = 'office-answer office-answer--wait';
        answer.textContent = '답변을 기다리는 중이에요.';
        li.appendChild(answer);
      }
      list.appendChild(li);
    }
  }

  // ------------------------------------------------------------------
  // 지난 대화 그리기
  // ------------------------------------------------------------------
  function updateHistoryBadge() {
    const badge = $('history-count');
    if (!badge) return;
    const count = state.historyGroups.length;
    if (!count) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    badge.hidden = false;
    badge.textContent = count > 99 ? '99+' : String(count);
  }

  function setHistoryNote(text) {
    state.historyNote = text || '';
    const note = $('history-note');
    if (note) note.textContent = state.historyNote || (state.historyOn ? NOTE_DEFAULT : NOTE_AUTO_OFF);
  }

  function renderHistoryChrome() {
    const note = $('history-note');
    if (note) note.textContent = state.historyNote || (state.historyOn ? NOTE_DEFAULT : NOTE_AUTO_OFF);

    const auto = $('history-auto');
    if (auto) auto.checked = state.historyOn;
    const autoText = $('history-auto-text');
    if (autoText) autoText.textContent = state.historyOn ? '켜짐' : '꺼짐';

    const summary = $('history-summary');
    if (summary) {
      const groups = state.historyGroups.length;
      const messages = state.historyGroups.reduce((sum, group) => sum + group.items.length, 0);
      summary.textContent = groups ? `대화 ${groups}건 · 메시지 ${messages}건` : '보관된 대화 없음';
    }
  }

  function buildHistoryDetail(group) {
    const detail = document.createElement('div');
    detail.className = 'history-detail';

    const meta = document.createElement('p');
    meta.className = 'history-detail-meta';
    const bits = [`${historyDayLabel(group.first_at)} ${timeLabel(group.first_at)}`];
    if (group.kind === 'meeting') bits.push(`자동 회의 ${group.turns}개 말풍선`);
    else bits.push(speakerOf(group.items[0].source).name);
    if (group.speakers.length) bits.push(group.speakers.join(' · '));
    meta.textContent = bits.join(' · ');
    detail.appendChild(meta);

    const conversation = document.createElement('div');
    conversation.className = 'history-conversation';
    appendConversation(conversation, group.items);
    detail.appendChild(conversation);
    return detail;
  }

  function historyNode(group) {
    const details = document.createElement('details');
    details.className = 'history-item';
    details.dataset.key = group.key;

    const summary = document.createElement('summary');
    summary.className = 'history-card';

    const top = document.createElement('span');
    top.className = 'history-line';

    if (group.kind === 'meeting') {
      const tag = document.createElement('span');
      tag.className = 'tag tag--meeting';
      tag.textContent = `🤝 자동 회의`;
      top.appendChild(tag);
      if (group.max_turns > 1) {
        const turns = document.createElement('span');
        turns.className = 'badge';
        turns.textContent = `${group.max_turns}턴`;
        top.appendChild(turns);
      }
    } else {
      const who = speakerOf(group.items[0].source);
      const tag = document.createElement('span');
      tag.className = `tag tag--${who.tone}`;
      tag.textContent = who.name;
      top.appendChild(tag);
    }

    const status = document.createElement('span');
    status.className = `chip ${group.status.cls}`;
    status.textContent = group.status.text;
    top.appendChild(status);

    const stamp = document.createElement('span');
    stamp.className = 'stamp';
    stamp.textContent = timeLabel(group.last_at);
    top.appendChild(stamp);

    const title = document.createElement('span');
    title.className = 'history-title';
    title.textContent = group.topic;

    const preview = document.createElement('span');
    preview.className = 'history-preview';
    preview.textContent = group.preview;

    const foot = document.createElement('span');
    foot.className = 'history-foot';
    const footBits =
      group.kind === 'meeting'
        ? [`회의 ${group.turns}/${group.max_turns}`]
        : [`말풍선 ${group.turns}개`];
    if (group.kind === 'meeting' && group.speakers.length) footBits.push(group.speakers.join(' · '));
    if (!state.historyOn) footBits.push('자동 보관 꺼짐');
    foot.textContent = footBits.join(' · ');

    summary.appendChild(top);
    summary.appendChild(title);
    summary.appendChild(preview);
    summary.appendChild(foot);

    details.appendChild(summary);

    const open = state.openGroups.has(group.key);
    details.open = open;

    let detailEl = null;
    const ensureDetail = () => {
      if (detailEl) return detailEl;
      detailEl = buildHistoryDetail(group);
      details.appendChild(detailEl);
      return detailEl;
    };

    details.addEventListener('toggle', () => {
      if (details.open) {
        state.openGroups.add(group.key);
        ensureDetail();
      } else {
        state.openGroups.delete(group.key);
      }
    });

    if (open) ensureDetail();
    return details;
  }

  function renderHistory() {
    const list = $('history-list');
    if (!list) return;

    renderHistoryChrome();

    const query = state.historyQuery.trim().toLowerCase();
    const groups = state.historyGroups;
    const shown = query ? groups.filter((group) => group.search.indexOf(query) >= 0) : groups;

    // 다시 그리기 전에 펼친 카드 상태를 기억한다.
    list.querySelectorAll('details[data-key]').forEach((node) => {
      if (node.open) state.openGroups.add(node.dataset.key);
      else state.openGroups.delete(node.dataset.key);
    });

    list.innerHTML = '';

    if (!groups.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.innerHTML =
        '<p>아직 보관된 대화가 없어요.</p><p class="history-empty-sub">로그인해 질문을 보내면 이 기기에 자동으로 쌓입니다.</p>';
      list.appendChild(empty);
      return;
    }

    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      const text = document.createElement('p');
      text.textContent = `‘${state.historyQuery.trim()}’에 해당하는 대화가 없어요.`;
      empty.appendChild(text);
      list.appendChild(empty);
      return;
    }

    let lastDay = '';
    for (const group of shown) {
      const day = historyDayLabel(group.last_at);
      if (day && day !== lastDay) {
        const divider = document.createElement('div');
        divider.className = 'day history-day';
        divider.textContent = day;
        list.appendChild(divider);
        lastDay = day;
      }
      list.appendChild(historyNode(group));
    }
  }

  function setStatus(text) {
    const status = $('chat-status');
    if (!status) return;
    status.textContent = text;
    status.classList.toggle('is-waiting', text === '다음 답변을 기다려요');
  }

  // ------------------------------------------------------------------
  // 탭 · 입력 모드
  // ------------------------------------------------------------------
  function applyTab(name, { refreshNow = true } = {}) {
    state.activeTab = name === 'chat' || name === 'history' ? name : 'office';
    document.querySelectorAll('.tab').forEach((tab) => {
      const active = tab.dataset.tab === state.activeTab;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    renderView();
    if (state.activeTab === 'history') renderHistory();
    if (state.session) {
      startPolling();
      if (refreshNow) refresh();
    }
  }

  function applyComposer() {
    document.querySelectorAll('.seg').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.mode === state.mode);
    });
    $('turn-pills').hidden = state.mode !== 'meeting';
    document.querySelectorAll('.pill').forEach((pill) => {
      const value = Number(pill.dataset.turns);
      pill.classList.toggle('is-active', value === state.turns);
      pill.setAttribute('aria-pressed', value === state.turns ? 'true' : 'false');
    });

    const hint = $('composer-hint');
    const input = $('chat-input');
    if (state.mode === 'meeting') {
      hint.textContent = `${state.turns}턴 회의 — 메타 뮤즈 → 피클 AI → 제미나이 순으로 돌아가며 이야기해요.`;
      input.placeholder = `${state.turns}턴 회의로 이야기할 주제나 질문을 적어 주세요.`;
    } else {
      hint.textContent = '한 번 묻고 답을 받아요. 세 AI와 돌아가며 이야기하려면 자동 회의를 켜세요.';
      input.placeholder = '메타 뮤즈에게 한 번 물어보세요.';
    }
  }

  // ------------------------------------------------------------------
  // 보내기
  // ------------------------------------------------------------------
  function archiveCreated(item) {
    if (item && archiveItems([item])) afterArchiveChange();
  }

  async function sendChat() {
    const input = $('chat-input');
    const button = $('chat-send');
    const text = input.value.trim();
    if (!text || !state.session) return;

    const body = { message: text, meeting_turns: 1, source: 'web' };
    if (state.mode === 'meeting') {
      body.meeting_turns = state.turns;
      delete body.source;
    }

    button.disabled = true;
    setStatus('보내는 중…');
    try {
      const created = await api('/api/muse-chat/pending', { method: 'POST', body });
      archiveCreated(created);
      input.value = '';
      autoGrow(input);
      await refresh();
      const log = $('chat-log');
      if (log) log.scrollTop = log.scrollHeight;
    } catch (error) {
      if (!(error instanceof AuthError)) setStatus(error.message || '보내지 못했어요.');
    } finally {
      button.disabled = false;
    }
  }

  async function sendOffice(event) {
    event.preventDefault();
    const input = $('office-input');
    const button = $('office-send');
    const text = input.value.trim();
    if (!text || !state.session) return;

    const selected = $('office-target').value;
    const target = ['pickle', 'gemini'].includes(selected) ? selected : 'web';
    button.disabled = true;
    try {
      const created = await api('/api/muse-chat/pending', {
        method: 'POST',
        body: { message: text, source: target, meeting_turns: 1 },
      });
      archiveCreated(created);
      input.value = '';
      await refresh();
    } catch (error) {
      if (!(error instanceof AuthError)) window.alert(error.message || '보내지 못했어요.');
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------
  // 폴링
  // ------------------------------------------------------------------
  function startPolling() {
    stopPolling();
    const every = state.activeTab === 'chat' ? POLL_CHAT_MS : POLL_OFFICE_MS;
    state.timer = setInterval(() => {
      if (document.hidden) return;
      refresh();
    }, every);
  }

  function stopPolling() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  // ------------------------------------------------------------------
  // 화면에서만 하는 정리 (보관된 '지난 대화'는 그대로)
  // ------------------------------------------------------------------
  function clearView() {
    for (const item of state.items) {
      if (item.status === 'done') state.hidden.add(item.id);
    }
    saveHidden();
    renderChat();
  }

  function undoClear() {
    state.hidden.clear();
    saveHidden();
    renderChat();
  }

  // ------------------------------------------------------------------
  // 지난 대화 설정
  // ------------------------------------------------------------------
  function setHistoryAuto(on) {
    state.historyOn = Boolean(on);
    writeHistoryAuto();
    state.historyNote = '';
    if (state.historyOn && archiveItems(state.items)) {
      afterArchiveChange();
    } else {
      renderHistoryChrome();
      updateHistoryBadge();
      if (state.activeTab === 'history') renderHistory();
    }
  }

  function askClearHistory() {
    $('history-clear').hidden = true;
    const box = $('history-clear-confirm');
    box.hidden = false;
    const yes = $('history-clear-yes');
    if (yes) yes.focus();
  }

  function cancelClearHistory() {
    $('history-clear-confirm').hidden = true;
    $('history-clear').hidden = false;
  }

  function confirmClearHistory() {
    // 지금 보이는 항목의 id 를 기억해 두었다가, 다음 피드에서 같은 대화가
    // 다시 올라와도 채우지 않는다. (비운 화면이 곧바로 되돌아오지 않게)
    for (const item of state.archive) state.clearedIds.add(item.id);
    while (state.clearedIds.size > 2500) {
      const oldest = state.clearedIds.values().next().value;
      state.clearedIds.delete(oldest);
    }
    state.archive = [];
    state.archiveClearedAt = new Date().toISOString();
    state.openGroups.clear();
    writeHistoryStore();
    cancelClearHistory();
    afterArchiveChange();
    setHistoryNote('이 기기의 보관 기록을 비웠어요. 새 대화부터 다시 쌓입니다.');
  }

  function onHistorySearch() {
    const input = $('history-search');
    state.historyQuery = input ? input.value : '';
    const clear = $('history-search-clear');
    if (clear) clear.hidden = !state.historyQuery;
    renderHistory();
  }

  // ------------------------------------------------------------------
  // 입력창
  // ------------------------------------------------------------------
  function autoGrow(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
  }

  function wire() {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => applyTab(tab.dataset.tab));
    });

    document.querySelectorAll('.seg').forEach((button) => {
      button.addEventListener('click', () => {
        state.mode = button.dataset.mode === 'meeting' ? 'meeting' : 'single';
        sessionStorage.setItem(MODE_KEY, state.mode);
        applyComposer();
        $('chat-input').focus();
      });
    });

    document.querySelectorAll('.pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const value = Number(pill.dataset.turns);
        if (!TURN_CHOICES.includes(value)) return;
        state.turns = value;
        sessionStorage.setItem(TURNS_KEY, String(value));
        applyComposer();
      });
    });

    $('chat-send').addEventListener('click', sendChat);
    $('office-form').addEventListener('submit', sendOffice);

    $('chat-input').addEventListener('input', (event) => autoGrow(event.target));
    $('chat-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendChat();
      }
    });

    $('clear-view').addEventListener('click', clearView);
    $('undo-clear').addEventListener('click', undoClear);
    $('logout').addEventListener('click', () => signOut(''));

    const loginShortcut = $('login-shortcut');
    if (loginShortcut) loginShortcut.addEventListener('click', () => applyTab('office'));
    const loginHistoryLink = $('login-history-link');
    if (loginHistoryLink) loginHistoryLink.addEventListener('click', () => applyTab('history'));

    const auto = $('history-auto');
    if (auto) auto.addEventListener('change', () => setHistoryAuto(auto.checked));

    const search = $('history-search');
    if (search) {
      search.addEventListener('input', onHistorySearch);
      search.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          search.value = '';
          onHistorySearch();
        }
      });
    }
    const searchClear = $('history-search-clear');
    if (searchClear) {
      searchClear.addEventListener('click', () => {
        if (search) search.value = '';
        onHistorySearch();
        if (search) search.focus();
      });
    }

    $('history-clear').addEventListener('click', askClearHistory);
    $('history-clear-cancel').addEventListener('click', cancelClearHistory);
    $('history-clear-yes').addEventListener('click', confirmClearHistory);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.session) refresh();
    });
  }

  // ------------------------------------------------------------------
  // 시작
  // ------------------------------------------------------------------
  function boot() {
    state.hidden = readHidden();
    state.mode = sessionStorage.getItem(MODE_KEY) === 'meeting' ? 'meeting' : 'single';
    const savedTurns = Number(sessionStorage.getItem(TURNS_KEY));
    state.turns = TURN_CHOICES.includes(savedTurns) ? savedTurns : 3;

    const saved = readHistoryStore();
    state.archive = saved.items;
    state.archiveClearedAt = saved.clearedAt;
    state.clearedIds = new Set(saved.clearedIds);
    state.historyOn = readHistoryAuto();
    state.historyGroups = buildHistoryGroups(state.archive);

    applyComposer();
    renderHistoryChrome();
    updateHistoryBadge();
    wire();

    state.session = readSession();
    if (!RELAY || !CLIENT_ID) {
      showLogin('');
      return;
    }
    if (state.session) {
      showApp();
    } else {
      showLogin('');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
