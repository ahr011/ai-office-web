/**
 * AI 비서실 대시보드 (GitHub Pages 정적 웹앱).
 *
 * - 세션 토큰은 sessionStorage 에만 둡니다. (탭을 닫으면 사라짐)
 * - 401 이 오면 즉시 로그아웃 화면으로 돌아갑니다.
 * - 비밀값은 이 파일에도, config.js 에도 없습니다.
 *
 * 탭 1 비서실 지시 : 대상 선택 → 1회 질문, 25초 폴링, 화면에 띄운 즉시 ack
 * 탭 2 에이전트 채팅방 : 28초 피드 동기화, 말풍선 대화, 정리·되돌리기는 화면에서만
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

  const POLL_OFFICE_MS = 25000;
  const POLL_CHAT_MS = 28000;
  const TURN_CHOICES = [4, 6, 8];
  const HEADER_RE = /^\[자동 회의\s+\d+\s*\/\s*\d+\]\s*/;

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
  // 화면 전환
  // ------------------------------------------------------------------
  function showLogin(note) {
    $('login-view').hidden = false;
    $('office-view').hidden = true;
    $('logout').hidden = true;
    $('whoami').textContent = '';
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
  }

  function showApp() {
    $('login-view').hidden = true;
    $('office-view').hidden = false;
    $('logout').hidden = false;
    $('whoami').textContent = (state.session && state.session.email) || '';
    applyTab(state.activeTab, { refreshNow: false });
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
    const same = date.toDateString() === now.toDateString();
    if (same) return '오늘';
    return `${date.getMonth() + 1}월 ${date.getDate()}일`;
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

    let lastDay = '';
    for (const item of visible) {
      const day = dateLabel(item.created_at);
      if (day && day !== lastDay) {
        const divider = document.createElement('div');
        divider.className = 'day';
        divider.textContent = day;
        log.appendChild(divider);
        lastDay = day;
      }

      const meeting = Boolean(item.meeting_id);
      const badge = meeting ? `회의 ${item.turn_index}/${item.max_turns}` : '';
      const turn = Number(item.turn_index || 1);

      if (turn <= 1) {
        log.appendChild(
          bubble({ side: 'me', name: '나', avatar: '🙋', text: stripHeader(item.message), badge })
        );
      } else {
        log.appendChild(relayBadge(item, speakerOf(item.source)));
      }

      if (item.status === 'done' && item.reply) {
        const who = speakerOf(item.source);
        log.appendChild(
          bubble({ side: 'left', tone: who.tone, name: who.name, avatar: who.avatar, text: item.reply, badge })
        );
        if (meeting && turn === Number(item.max_turns)) {
          const end = document.createElement('div');
          end.className = 'relay relay--end';
          end.textContent = `✅ 회의 ${turn}/${item.max_turns} 마무리`;
          log.appendChild(end);
        }
      }
    }

    const waiting = visible.filter((item) => item.status === 'pending');
    if (waiting.length) {
      const latest = waiting[waiting.length - 1];
      const who = speakerOf(latest.source);
      log.appendChild(
        bubble({
          side: 'left',
          tone: who.tone,
          name: who.name,
          avatar: who.avatar,
          text: '답변을 준비하고 있어요…',
          pending: true,
        })
      );
      setStatus('다음 답변을 기다려요');
    } else {
      setStatus('새 소식이 없어요 · 28초마다 확인해요');
    }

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
    state.activeTab = name === 'chat' ? 'chat' : 'office';
    document.querySelectorAll('.tab').forEach((tab) => {
      const active = tab.dataset.tab === state.activeTab;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('panel-office').hidden = state.activeTab !== 'office';
    $('panel-chat').hidden = state.activeTab !== 'chat';
    if (state.session) startPolling();
    if (state.session && refreshNow) refresh();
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
      await api('/api/muse-chat/pending', { method: 'POST', body });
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
      await api('/api/muse-chat/pending', { method: 'POST', body: { message: text, source: target, meeting_turns: 1 } });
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
  // 화면에서만 하는 정리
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
    state.turns = TURN_CHOICES.includes(savedTurns) ? savedTurns : 4;
    applyComposer();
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
