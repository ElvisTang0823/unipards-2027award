let socket;
let previewEnabled = false;
let studioModeEnabled = false;
let selectedScene = '';
let obsState = { status: 'not-configured', scenes: [], previewScene: '', programScene: '' };
let macros = [];
let editingMacroId = null;
let runningMacroIds = new Set();
const sceneItemsByName = new Map();
let replayConfig = {
  mediaSourceName: '',
  replaySceneName: '',
  autoSwitchScene: true,
  loadDelayMs: 500
};

function connectSocket() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
  socket.addEventListener('open', () => {
    sendMessage({ e: 'obs-preview', v: previewEnabled ? 1 : 0 });
    sendMessage({ type: 'obs:getReplayMediaSources' });
  });
  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      return;
    }
    if (message.e === 'obs-state') {
      obsState = message.d || obsState;
      renderState();
    }
    if (message.e === 'obs-frames') {
      setImage('previewImage', message.preview);
      setImage('programImage', message.program);
    }
    if (message.e === 'obs-items') {
      sceneItemsByName.set(message.scene, message.items || []);
      document.querySelectorAll('.macro-source-select').forEach((select) => {
        if (select.dataset.sceneName !== message.scene) return;
        const selectedName = select.value;
        select.replaceChildren();
        for (const item of message.items || []) {
          const name = item.sourceName || `圖層 ${item.sceneItemId}`;
          const option = document.createElement('option');
          option.value = name;
          option.textContent = name;
          select.appendChild(option);
        }
        if (selectedName) select.value = selectedName;
      });
      if (message.scene === selectedScene) renderItems(message.scene, message.items || []);
    }
    if (message.type === 'obs:macrosUpdated') {
      macros = Array.isArray(message.macros) ? message.macros : [];
      renderMacros();
    }
    if (message.type === 'obs:macroStatus') {
      if (message.running) runningMacroIds.add(String(message.macroId));
      else runningMacroIds.delete(String(message.macroId));
      renderMacros();
      if (!message.running && message.error) window.alert(message.error);
    }
    if (message.type === 'obs:replaySaved') {
      showToast('已儲存重播');
    }
    if (message.type === 'obs:replayCommandAccepted') {
      showToast(message.active ? '正在啟用重播緩衷...' : '正在停止重播緩衝...');
    }
    if (message.type === 'obs:replayConfigUpdated') {
      replayConfig = message.config || replayConfig;
      renderReplaySettings();
    }
    if (message.type === 'obs:replayMediaSources') {
      renderReplayMediaSources(message.inputs || []);
    }
    if (message.e === 'obs-command-error') {
      const text = message.message || 'OBS command failed';
      showToast(text);
      window.alert(text);
    }
  });
  socket.addEventListener('close', () => window.setTimeout(connectSocket, 1000));
}

function sendMessage(message) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function setImage(id, imageData) {
  if (!imageData) return;
  const element = document.getElementById(id);
  element.src = imageData.startsWith('data:image/') ? imageData : `data:image/jpeg;base64,${imageData}`;
}

function renderState() {
  const status = document.getElementById('obsStatusText');
  const light = document.getElementById('obsStatusLight');
  const labels = {
    connected: 'OBS 已連線',
    connecting: 'OBS 連線中',
    reconnecting: 'OBS 重連中',
    disconnected: 'OBS 已斷線',
    'not-configured': 'OBS 未設定'
  };
  status.textContent = labels[obsState.status] || obsState.status;
  light.className = `status-light ${obsState.status}`;
  studioModeEnabled = obsState.studioModeEnabled === true;
  const studioToggle = document.getElementById('studioToggle');
  studioToggle.textContent = `工作室模式：${studioModeEnabled ? '開啟' : '關閉'}`;
  studioToggle.classList.toggle('active', studioModeEnabled);
  const liveButton = document.getElementById('liveToggle');
  liveButton.textContent = obsState.streamActive ? 'LIVE ●' : 'LIVE';
  liveButton.classList.toggle('active', obsState.streamActive === true);
  const replayButton = document.getElementById('replayBufferToggle');
  replayButton.textContent = obsState.replayBufferActive ? 'REPLAY BUFFER ●' : 'REPLAY BUFFER';
  replayButton.classList.toggle('active', obsState.replayBufferActive === true);
  replayButton.title = obsState.status === 'connected'
    ? '開關 OBS 重播緩衝；若回報 unavailable，請在 OBS 設定 > 輸出中啟用 Replay Buffer'
    : '請先確認 OBS 已連線';
  document.getElementById('saveReplayButton').disabled = obsState.replayBufferActive !== true;
  document.getElementById('saveAutoReplayButton').disabled = obsState.replayBufferActive !== true;
  renderScenes();
  renderReplaySettings();
}

function renderScenes() {
  const container = document.getElementById('sceneButtons');
  container.replaceChildren();
  for (const scene of obsState.scenes || []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'scene-button';
    button.textContent = scene;
    button.classList.toggle('selected', scene === selectedScene);
    button.classList.toggle('preview', scene === obsState.previewScene);
    button.classList.toggle('program', scene === obsState.programScene);
    button.addEventListener('click', () => selectScene(scene));
    container.appendChild(button);
  }
}

function selectScene(scene) {
  selectedScene = scene;
  renderScenes();
  sendMessage({
    e: studioModeEnabled ? 'obs-set-preview' : 'obs-set-program',
    scene
  });
  sendMessage({ e: 'obs-get-items', scene });
}

function renderItems(scene, items) {
  const container = document.getElementById('sceneItems');
  container.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = '目前場景沒有圖層';
    container.appendChild(empty);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'scene-item';
    const name = document.createElement('span');
    name.textContent = item.sourceName || `圖層 ${item.sceneItemId}`;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = `item-toggle ${item.sceneItemEnabled ? 'enabled' : ''}`;
    toggle.textContent = item.sceneItemEnabled ? '隱藏' : '顯示';
    toggle.addEventListener('click', () => {
      sendMessage({
        e: 'obs-set-item',
        scene,
        id: item.sceneItemId,
        enabled: !item.sceneItemEnabled
      });
      item.sceneItemEnabled = !item.sceneItemEnabled;
      toggle.textContent = item.sceneItemEnabled ? '隱藏' : '顯示';
      toggle.classList.toggle('enabled', item.sceneItemEnabled);
    });
    row.append(name, toggle);
    container.appendChild(row);
  }
}

document.getElementById('previewToggle').addEventListener('click', (event) => {
  previewEnabled = !previewEnabled;
  event.currentTarget.textContent = previewEnabled ? '暫停預覽' : '開啟預覽';
  event.currentTarget.classList.toggle('active', previewEnabled);
  sendMessage({ e: 'obs-preview', v: previewEnabled ? 1 : 0 });
});

document.getElementById('studioToggle').addEventListener('click', () => {
  sendMessage({ e: 'obs-set-studio', enabled: !studioModeEnabled });
});

document.getElementById('transitionButton').addEventListener('click', () => {
  sendMessage({ e: 'obs-transition' });
});

document.getElementById('liveToggle').addEventListener('click', () => {
  const starting = !obsState.streamActive;
  if (!window.confirm(starting ? '確定開始直播推流？' : '確定停止直播推流？')) return;
  sendMessage({ type: 'obs:setStream', active: starting });
});

document.getElementById('replayBufferToggle').addEventListener('click', () => {
  if (!obsState.status || obsState.status !== 'connected') {
    showToast('OBS 尚未連線，請確認 OBS WebSocket 已啟用');
    window.alert('OBS 尚未連線，請確認 OBS WebSocket 已啟用');
    return;
  }
  showToast(obsState.replayBufferActive ? '正在停止重播緩衝...' : '正在啟用重播緩衝...');
  sendMessage({ type: 'obs:setReplayBuffer', active: !obsState.replayBufferActive });
});

document.getElementById('saveReplayButton').addEventListener('click', () => {
  sendMessage({ type: 'obs:saveReplay' });
});

document.getElementById('saveAutoReplayButton').addEventListener('click', () => {
  sendMessage({ type: 'obs:saveAndAutoReplay' });
});

function renderMacros() {
  const grid = document.getElementById('macroGrid');
  grid.replaceChildren();
  for (const macro of macros) {
    const card = document.createElement('div');
    card.className = 'macro-card';
    card.style.background = macro.color || '#e67e22';
    card.classList.toggle('running', runningMacroIds.has(macro.id));

    const runButton = document.createElement('button');
    runButton.type = 'button';
    runButton.className = 'macro-run';
    runButton.textContent = runningMacroIds.has(macro.id) ? '執行中...' : macro.label;
    runButton.disabled = runningMacroIds.has(macro.id);
    runButton.addEventListener('click', () => {
      if (runningMacroIds.has(macro.id)) return;
      runningMacroIds.add(macro.id);
      renderMacros();
      sendMessage({ type: 'obs:runMacro', macroId: macro.id });
    });

    const actions = document.createElement('div');
    actions.className = 'macro-card-actions';
    const editButton = document.createElement('button');
    editButton.type = 'button';
    editButton.title = '編輯';
    editButton.textContent = '✎';
    editButton.addEventListener('click', () => openMacroEditor(macro));
    const deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.title = '刪除';
    deleteButton.textContent = '✕';
    deleteButton.addEventListener('click', () => deleteMacro(macro));
    actions.append(editButton, deleteButton);
    card.append(runButton, actions);
    grid.appendChild(card);
  }
}

async function deleteMacro(macro) {
  if (!window.confirm(`確定刪除巨集「${macro.label}」？`)) return;
  const nextMacros = macros.filter((item) => item.id !== macro.id);
  await saveMacros(nextMacros);
}

async function saveMacros(nextMacros) {
  try {
    const response = await fetch('/api/obs/macros', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ obsMacros: nextMacros })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '儲存巨集失敗');
    macros = result.macros || nextMacros;
    renderMacros();
  } catch (error) {
    window.alert(error.message);
  }
}

function openMacroEditor(macro = null) {
  editingMacroId = macro ? macro.id : null;
  document.getElementById('macroEditorTitle').textContent = macro ? '編輯 Macro' : '新增 Macro';
  document.getElementById('macroLabel').value = macro ? macro.label : '';
  document.getElementById('macroColor').value = macro ? macro.color : '#e67e22';
  const stepsContainer = document.getElementById('macroSteps');
  stepsContainer.replaceChildren();
  const steps = macro && Array.isArray(macro.steps) ? macro.steps : [{ type: 'delay', ms: 500 }];
  for (const step of steps) addMacroStepRow(step);
  document.getElementById('macroEditor').showModal();
}

function closeMacroEditor() {
  document.getElementById('macroEditor').close();
  editingMacroId = null;
}

function addMacroStepRow(step = { type: 'delay', ms: 500 }) {
  const row = document.createElement('div');
  row.className = 'macro-step';
  row.dataset.step = JSON.stringify(step);

  const typeLabel = document.createElement('label');
  typeLabel.textContent = '動作類型';
  const typeSelect = document.createElement('select');
  const options = [
    ['setPreviewScene', '切換 Preview 場景'],
    ['setProgramScene', '切換 Program 場景'],
    ['triggerTransition', '觸發轉場'],
    ['setSourceVisible', '設定圖層顯示'],
    ['saveAndAutoReplay', '儲存並自動重播'],
    ['delay', '等待延遲']
  ];
  for (const [value, label] of options) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    typeSelect.appendChild(option);
  }
  typeSelect.value = step.type || 'delay';
  typeLabel.appendChild(typeSelect);

  const fields = document.createElement('div');
  fields.className = 'macro-step-fields';
  const actions = document.createElement('div');
  actions.className = 'macro-step-actions';

  function refreshFields() {
    fields.replaceChildren();
    const type = typeSelect.value;
    if (type === 'setPreviewScene' || type === 'setProgramScene') {
      fields.append(createSceneSelect(step.sceneName || '', (value) => {
        step.sceneName = value;
        row.dataset.step = JSON.stringify(step);
      }));
    } else if (type === 'setSourceVisible') {
      const sceneSelect = createSceneSelect(step.sceneName || '', (value) => {
        step.sceneName = value;
        step.sourceName = '';
        row.dataset.step = JSON.stringify(step);
        refreshFields();
      });
      fields.append(sceneSelect);
      fields.append(createSourceSelect(step.sceneName || '', step.sourceName || '', (value) => {
        step.sourceName = value;
        row.dataset.step = JSON.stringify(step);
      }));
      const visibleLabel = document.createElement('label');
      visibleLabel.className = 'visible-toggle';
      const visible = document.createElement('input');
      visible.type = 'checkbox';
      visible.checked = step.visible !== false;
      visible.addEventListener('change', () => {
        step.visible = visible.checked;
        row.dataset.step = JSON.stringify(step);
      });
      visibleLabel.append(visible, document.createTextNode('顯示圖層'));
      fields.append(visibleLabel);
    } else if (type === 'delay') {
      const label = document.createElement('label');
      label.textContent = '毫秒';
      const input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '30000';
      input.value = String(Math.min(30000, Math.max(0, Number(step.ms) || 0)));
      input.addEventListener('input', () => {
        step.ms = Math.min(30000, Math.max(0, Number(input.value) || 0));
        row.dataset.step = JSON.stringify(step);
      });
      label.appendChild(input);
      fields.appendChild(label);
    } else {
      const note = document.createElement('span');
      note.textContent = type === 'saveAndAutoReplay'
        ? '儲存重播並依設定自動切換'
        : '執行工作室模式轉場';
      fields.appendChild(note);
    }
  }

  typeSelect.addEventListener('change', () => {
    step.type = typeSelect.value;
    if (typeSelect.value === 'delay') step.ms = 500;
    row.dataset.step = JSON.stringify(step);
    refreshFields();
  });

  const upButton = document.createElement('button');
  upButton.type = 'button';
  upButton.textContent = '▲';
  upButton.addEventListener('click', () => {
    if (row.previousElementSibling) row.parentElement.insertBefore(row, row.previousElementSibling);
  });
  const downButton = document.createElement('button');
  downButton.type = 'button';
  downButton.textContent = '▼';
  downButton.addEventListener('click', () => {
    if (row.nextElementSibling) row.parentElement.insertBefore(row.nextElementSibling, row);
  });
  const removeButton = document.createElement('button');
  removeButton.type = 'button';
  removeButton.textContent = '✕';
  removeButton.addEventListener('click', () => row.remove());
  actions.append(upButton, downButton, removeButton);
  row.append(typeLabel, fields, actions);
  document.getElementById('macroSteps').appendChild(row);
  refreshFields();
}

function createSceneSelect(selectedName, onChange) {
  const label = document.createElement('label');
  label.textContent = '場景';
  const select = document.createElement('select');
  for (const scene of obsState.scenes || []) {
    const option = document.createElement('option');
    option.value = scene;
    option.textContent = scene;
    select.appendChild(option);
  }
  if (selectedName) select.value = selectedName;
  select.addEventListener('change', () => onChange(select.value));
  label.appendChild(select);
  return label;
}

function createSourceSelect(sceneName, selectedName, onChange) {
  const label = document.createElement('label');
  label.textContent = '圖層';
  const select = document.createElement('select');
  select.className = 'macro-source-select';
  select.dataset.sceneName = sceneName;
  const items = sceneItemsByName.get(sceneName) || [];
  for (const item of items) {
    const name = item.sourceName || `圖層 ${item.sceneItemId}`;
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  }
  if (selectedName) select.value = selectedName;
  select.addEventListener('change', () => onChange(select.value));
  label.appendChild(select);
  if (sceneName) sendMessage({ e: 'obs-get-items', scene: sceneName });
  return label;
}

function collectMacroSteps() {
  const steps = [];
  for (const row of document.querySelectorAll('#macroSteps .macro-step')) {
    const step = JSON.parse(row.dataset.step || '{}');
    steps.push(step);
  }
  return steps;
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'obs-toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  window.setTimeout(() => toast.remove(), 3000);
}

function renderReplaySettings() {
  const sceneSelect = document.getElementById('replayScene');
  const selectedSceneName = replayConfig.replaySceneName || '';
  sceneSelect.replaceChildren();
  const emptyScene = document.createElement('option');
  emptyScene.value = '';
  emptyScene.textContent = '不設定';
  sceneSelect.appendChild(emptyScene);
  for (const scene of obsState.scenes || []) {
    const option = document.createElement('option');
    option.value = scene;
    option.textContent = scene;
    sceneSelect.appendChild(option);
  }
  sceneSelect.value = selectedSceneName;
  document.getElementById('replayAutoSwitch').checked = replayConfig.autoSwitchScene !== false;
  document.getElementById('replayLoadDelay').value = String(replayConfig.loadDelayMs ?? 500);
}

function renderReplayMediaSources(inputs) {
  const select = document.getElementById('replayMediaSource');
  let selectedName = replayConfig.mediaSourceName || '';
  if (!selectedName && inputs.length === 1) {
    selectedName = inputs[0].inputName;
    replayConfig = { ...replayConfig, mediaSourceName: selectedName };
  }
  select.replaceChildren();
  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = '不設定';
  select.appendChild(empty);
  for (const input of inputs) {
    const option = document.createElement('option');
    option.value = input.inputName;
    option.textContent = input.inputName;
    select.appendChild(option);
  }
  select.value = selectedName;
  if (replayConfig.mediaSourceName === selectedName && inputs.length === 1) {
    fetch('/api/obs/replay-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(replayConfig)
    }).catch(() => {});
  }
}

async function init() {
  try {
    const response = await fetch('/api/data');
    const db = await response.json();
    macros = Array.isArray(db.obsMacros) ? db.obsMacros : [];
    replayConfig = db.obsReplayConfig || replayConfig;
  } catch (error) {
    macros = [];
  }
  renderMacros();
  renderReplaySettings();
  connectSocket();
}

document.getElementById('addMacroButton').addEventListener('click', () => openMacroEditor());
document.getElementById('closeMacroEditor').addEventListener('click', closeMacroEditor);
document.getElementById('cancelMacroEditor').addEventListener('click', closeMacroEditor);
document.getElementById('addMacroStep').addEventListener('click', () => addMacroStepRow());
document.getElementById('saveReplayConfig').addEventListener('click', async () => {
  replayConfig = {
    mediaSourceName: document.getElementById('replayMediaSource').value,
    replaySceneName: document.getElementById('replayScene').value,
    autoSwitchScene: document.getElementById('replayAutoSwitch').checked,
    loadDelayMs: Math.min(30000, Math.max(0, Number(document.getElementById('replayLoadDelay').value) || 0))
  };
  try {
    const response = await fetch('/api/obs/replay-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(replayConfig)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '儲存重播設定失敗');
    replayConfig = result.config || replayConfig;
    showToast('重播設定已儲存');
  } catch (error) {
    window.alert(error.message);
  }
});
document.querySelectorAll('#macroColorPresets button').forEach((button) => {
  button.addEventListener('click', () => {
    document.getElementById('macroColor').value = button.dataset.color;
  });
});
document.getElementById('macroEditorForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const label = document.getElementById('macroLabel').value.trim();
  if (!label) return;
  const macro = {
    id: editingMacroId || `macro_${Date.now()}`,
    label,
    color: document.getElementById('macroColor').value,
    steps: collectMacroSteps()
  };
  const nextMacros = editingMacroId
    ? macros.map((item) => item.id === editingMacroId ? macro : item)
    : [...macros, macro];
  await saveMacros(nextMacros);
  closeMacroEditor();
});

init();
