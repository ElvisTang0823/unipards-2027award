const liveTitle = document.getElementById('liveTitle');
    const liveDetail = document.getElementById('liveDetail');
    let data = { guests: [], awards: [], ceremonies: [] };
    let liveState = { activeType: 'none', stage: 'idle', payload: {} };
    let compactState = { t: 'n', i: '', s: 'idle' };
    let ceremonyVisible = false;
    let activeCeremonyId = '';
    let replaySocket = null;
    let replaySeeking = false;
    let replayStatus = { loaded: false, duration: 0, cursor: 0, mediaState: 'none' };

    function formatReplayTime(milliseconds) {
      const safe = Math.max(0, Number(milliseconds) || 0);
      const minutes = Math.floor(safe / 60000);
      const seconds = Math.floor((safe % 60000) / 1000);
      const millis = Math.floor(safe % 1000);
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
    }

    function renderReplayStatus(status) {
      replayStatus = status || replayStatus;
      const timeline = document.getElementById('replayTimeline');
      const action = document.getElementById('replayActionButton');
      const duration = Math.max(0, Number(replayStatus.duration) || 0);
      const cursor = Math.max(0, Math.min(duration, Number(replayStatus.cursor) || 0));
      timeline.disabled = !replayStatus.loaded || duration <= 0;
      action.disabled = !replayStatus.loaded;
      timeline.max = String(duration);
      if (!replaySeeking) timeline.value = String(cursor);
      document.getElementById('replaySourceName').textContent = replayStatus.loaded
        ? (replayStatus.sourceName || '重播媒體來源')
        : '尚未載入重播';
      document.getElementById('replayCurrentTime').textContent = formatReplayTime(cursor);
      document.getElementById('replayDuration').textContent = formatReplayTime(duration);
      const playing = String(replayStatus.mediaState).toUpperCase().includes('PLAYING');
      action.textContent = playing ? '暫停' : '播放';
      action.dataset.action = playing ? 'pause' : 'play';
    }

    function sendReplayMessage(message) {
      if (replaySocket && replaySocket.readyState === WebSocket.OPEN) replaySocket.send(JSON.stringify(message));
    }

    function makeNote(item, type) {
      const label = document.createElement('label');
      label.className = 'note-label';
      label.append(document.createTextNode('現場筆記 · 發音 / 提醒 / 致謝'));
      const note = document.createElement('textarea');
      const storageKey = `nks-mc-note:${type}:${item.id || item.name || item.org}`;
      note.value = localStorage.getItem(storageKey) || '';
      note.placeholder = '僅保存在這台裝置的瀏覽器';
      note.addEventListener('input', () => localStorage.setItem(storageKey, note.value));
      label.append(note);
      return label;
    }

    function makeCard(item, type, detail) {
      const card = document.createElement('article');
      const isLive = liveState.activeType === type && liveState.payload?.id === item.id;
      if (isLive) card.classList.add('is-live');
      const info = document.createElement('div');
      const badge = document.createElement('div');
      badge.className = 'item-type';
      badge.textContent = isLive ? '目前正在大螢幕顯示' : (type === 'guest' ? '致詞嘉賓' : type === 'ceremony' ? '儀式名稱' : '獎項');
      const title = document.createElement('h3');
      title.className = 'item-title';
      title.textContent = type === 'guest'
        ? (item.name || '未命名嘉賓')
        : type === 'ceremony'
          ? (item.title || '未命名儀式')
          : (item.name || '未命名獎項');
      const subtitle = document.createElement('p');
      subtitle.className = 'item-detail';
      subtitle.textContent = detail;
      info.append(badge, title, subtitle);
      card.append(info, makeNote(item, type));
      return card;
    }

    function render() {
      const guestList = document.getElementById('guestList');
      const ceremonyList = document.getElementById('ceremonyList');
      const awardList = document.getElementById('awardList');
      guestList.replaceChildren();
      ceremonyList.replaceChildren();
      awardList.replaceChildren();
      (data.guests || []).forEach((guest) => {
        guestList.append(makeCard(guest, 'guest', [guest.org, guest.jobTitle].filter(Boolean).join(' · ')));
      });
      (data.ceremonies || []).forEach((ceremony) => {
        ceremonyList.append(makeCard(ceremony, 'ceremony', ceremony.subtitle || ''));
      });
      (data.awards || []).forEach((award) => {
        const teams = String(award.winnerTeams || '').trim().split(/\s+/).filter(Boolean).map((team) => `Team ${team}`).join(' · ');
        awardList.append(makeCard(award, 'award', [teams, award.winnerName].filter(Boolean).join(' · ')));
      });
      document.getElementById('empty').hidden = Boolean(
        guestList.childElementCount || ceremonyList.childElementCount || awardList.childElementCount
      );
    }

    function renderLiveState(state) {
      liveState = state || { activeType: 'none', stage: 'idle', payload: {} };
      const isActive = liveState.activeType !== 'none';
      const liveBadge = document.getElementById('liveBadge');
      liveBadge.textContent = isActive ? 'PGM LIVE · 正在播出' : 'PGM 待命';
      liveBadge.classList.toggle('is-active', isActive);
      if (liveState.activeType === 'guest') {
        liveTitle.textContent = liveState.payload.name || '致詞嘉賓';
        liveDetail.textContent = [liveState.payload.org, liveState.payload.jobTitle].filter(Boolean).join(' · ');
      } else if (liveState.activeType === 'award') {
        liveTitle.textContent = liveState.payload.name || '頒獎流程';
        const teams = String(liveState.payload.winnerTeams || '').trim().split(/\s+/).filter(Boolean).map((team) => `Team ${team}`).join(' · ');
        const stageLabel = liveState.stage === 'preview' ? '獎項預覽' : liveState.stage === 'opening_envelope' ? '開信封' : '下底字卡';
        liveDetail.textContent = `${stageLabel}${liveState.stage === 'preview' || !teams ? '' : ` · ${teams}`}`;
      } else if (liveState.activeType === 'ceremony') {
        liveTitle.textContent = liveState.payload.title || '儀式名稱';
        liveDetail.textContent = liveState.payload.subtitle || '';
      } else {
        liveTitle.textContent = '目前沒有字卡';
        liveDetail.textContent = '等待導播發送';
      }
      render();
    }

    function renderCompactState(message) {
      compactState = message;
      if (ceremonyVisible) {
        const ceremony = (data.ceremonies || []).find((item) => item.id === activeCeremonyId) || {};
        renderLiveState({ activeType: 'ceremony', stage: 'showing', payload: ceremony });
        return;
      }
      const activeType = message.t === 'g' ? 'guest' : message.t === 'a' ? 'award' : 'none';
      const items = activeType === 'guest' ? data.guests : activeType === 'award' ? data.awards : [];
      const payload = items.find((item) => String(item.id) === String(message.i)) || {};
      const stage = message.s === 'oe' ? 'opening_envelope' : message.s === 'sl' ? 'showing_lower_third' : message.s === 'pv' ? 'preview' : message.s;
      renderLiveState({ activeType, stage, payload });
    }

    async function loadData() {
      try {
        const response = await fetch('/api/data', { cache: 'no-store' });
        if (!response.ok) throw new Error('資料讀取失敗');
        data = await response.json();
        render();
        renderCompactState(compactState);
      } catch (error) {
        liveDetail.textContent = '流程資料暫時無法載入';
      }
    }

    function connectSocket() {
      const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      replaySocket = socket;
      socket.addEventListener('open', () => {
        sendReplayMessage({ type: 'obs:getReplayMediaStatus' });
      });
      socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch (error) {
          return;
        }
        if (message.type === 'obs:replayMediaStatus') renderReplayStatus(message);
        if (message.type === 'obs:replaySaved') {
          window.setTimeout(() => sendReplayMessage({ type: 'obs:getReplayMediaStatus' }), 800);
        }
        if (message.e === 's') renderCompactState(message);
        if (message.e === 'c') {
          ceremonyVisible = message.v === 1;
          activeCeremonyId = ceremonyVisible ? message.i || '' : '';
          renderCompactState(compactState);
        }
        if (message.e === 'd') {
          data = message.d;
          render();
          renderCompactState(compactState);
        }
      });
      socket.addEventListener('close', () => window.setTimeout(connectSocket, 1000));
    }
    const replayTimeline = document.getElementById('replayTimeline');
    replayTimeline.addEventListener('pointerdown', () => { replaySeeking = true; });
    replayTimeline.addEventListener('input', () => {
      replaySeeking = true;
      const cursor = Number(replayTimeline.value) || 0;
      document.getElementById('replayCurrentTime').textContent = formatReplayTime(cursor);
      sendReplayMessage({ type: 'obs:seekReplayMedia', cursorMs: cursor });
    });
    replayTimeline.addEventListener('change', () => {
      replaySeeking = false;
      sendReplayMessage({ type: 'obs:getReplayMediaStatus' });
    });
    replayTimeline.addEventListener('pointerup', () => {
      replaySeeking = false;
      sendReplayMessage({ type: 'obs:getReplayMediaStatus' });
    });
    replayTimeline.addEventListener('pointercancel', () => {
      replaySeeking = false;
      sendReplayMessage({ type: 'obs:getReplayMediaStatus' });
    });
    document.getElementById('replayActionButton').addEventListener('click', (event) => {
      sendReplayMessage({
        type: 'obs:replayMediaAction',
        action: event.currentTarget.dataset.action === 'pause' ? 'pause' : 'play'
      });
    });
    window.setInterval(() => {
      if (!replaySeeking) sendReplayMessage({ type: 'obs:getReplayMediaStatus' });
    }, 500);
    connectSocket();
    loadData();
