const OBSWebSocket = require('obs-websocket-js').default;

class ObsBridge {
  constructor({ url = '', password = '', broadcast = () => {}, replayConfig = {} } = {}) {
    this.url = url;
    this.password = password;
    this.broadcast = broadcast;
    this.obs = new OBSWebSocket();
    this.reconnectTimer = null;
    this.captureTimer = null;
    this.capturing = false;
    this.previewWanted = false;
    this.runningMacros = new Set();
    this.replayConfig = {
      mediaSourceName: typeof replayConfig.mediaSourceName === 'string' ? replayConfig.mediaSourceName : '',
      replaySceneName: typeof replayConfig.replaySceneName === 'string' ? replayConfig.replaySceneName : '',
      autoSwitchScene: replayConfig.autoSwitchScene !== false,
      loadDelayMs: Math.min(30000, Math.max(0, Number(replayConfig.loadDelayMs) || 500)),
      replaySeconds: Math.min(3600, Math.max(1, Number(replayConfig.replaySeconds) || 60))
    };
    this.state = {
      status: url ? 'disconnected' : 'not-configured',
      studioModeEnabled: false,
      scenes: [],
      previewScene: '',
      programScene: '',
      streamActive: false,
      replayBufferActive: false
    };
  }

  start() {
    if (!this.url) return;
    this.connect();
  }

  async connect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.updateState({ status: 'connecting' });
    try {
      await this.obs.connect(this.url, this.password || undefined);
      this.updateState({ status: 'connected' });
      this.bindEvents();
      await this.refreshState();
      if (this.previewWanted) this.setPreviewActive(true);
      console.log(`Connected to OBS at ${this.url}`);
    } catch (error) {
      this.updateState({ status: 'reconnecting' });
      console.warn(`OBS connection failed: ${error.message}`);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (!this.url || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 5000);
  }

  bindEvents() {
    this.obs.on('ConnectionClosed', () => {
      this.updateState({ status: 'reconnecting' });
      this.scheduleReconnect();
    });
    this.obs.on('ConnectionError', (error) => {
      console.warn(`OBS WebSocket error: ${error.message || error}`);
    });
    this.obs.on('CurrentPreviewSceneChanged', (event) => {
      this.updateState({ previewScene: event.sceneName || '' });
    });
    this.obs.on('CurrentProgramSceneChanged', (event) => {
      this.updateState({ programScene: event.sceneName || '' });
    });
    this.obs.on('StudioModeStateChanged', (event) => {
      this.updateState({ studioModeEnabled: event.studioModeEnabled === true });
    });
    this.obs.on('StreamStateChanged', (event) => {
      this.updateState({ streamActive: event.outputActive === true });
    });
    this.obs.on('ReplayBufferStateChanged', (event) => {
      this.updateState({ replayBufferActive: event.outputActive === true });
    });
    this.obs.on('ReplayBufferSaved', (event) => {
      this.broadcast({
        type: 'obs:replaySaved',
        savedReplayPath: event.savedReplayPath || ''
      });
    });
    this.obs.on('SceneListChanged', () => {
      this.refreshScenes().catch(() => {});
    });
  }

  updateState(patch) {
    this.state = { ...this.state, ...patch };
    this.broadcast({ e: 'obs-state', d: this.state });
  }

  getState() {
    return this.state;
  }

  async refreshScenes() {
    if (this.state.status !== 'connected') return;
    const result = await this.obs.call('GetSceneList');
    this.updateState({
      scenes: (result.scenes || []).map((scene) => scene.sceneName),
      previewScene: result.currentPreviewSceneName || this.state.previewScene,
      programScene: result.currentProgramSceneName || this.state.programScene
    });
  }

  async refreshState() {
    if (this.state.status !== 'connected') return;
    await Promise.all([
      this.refreshScenes().catch(() => {}),
      this.obs.call('GetStreamStatus').then((result) => {
        this.updateState({ streamActive: result.outputActive === true });
      }).catch(() => {}),
      this.obs.call('GetReplayBufferStatus').then((result) => {
        this.updateState({ replayBufferActive: result.outputActive === true });
      }).catch(() => {}),
      this.obs.call('GetStudioModeEnabled').then((result) => {
        this.updateState({ studioModeEnabled: result.studioModeEnabled === true });
      }).catch(() => {}),
      this.obs.call('GetCurrentPreviewScene').then((result) => {
        this.updateState({ previewScene: result.currentPreviewSceneName || '' });
      }).catch(() => {}),
      this.obs.call('GetCurrentProgramScene').then((result) => {
        this.updateState({ programScene: result.currentProgramSceneName || '' });
      }).catch(() => {})
    ]);
  }

  setPreviewActive(active) {
    this.previewWanted = active;
    if (active && this.url && this.state.status === 'connected' && !this.captureTimer) {
      this.captureTimer = setInterval(() => this.captureFrames(), 200);
      this.captureFrames();
    } else if (!active && this.captureTimer) {
      clearInterval(this.captureTimer);
      this.captureTimer = null;
    }
  }

  async captureFrames() {
    if (!this.previewWanted || this.capturing || this.state.status !== 'connected') return;
    this.capturing = true;
    try {
      const previewName = this.state.previewScene;
      const programName = this.state.programScene;
      const captures = await Promise.all([
        previewName ? this.obs.call('GetSourceScreenshot', {
          sourceName: previewName,
          imageFormat: 'jpg',
          imageWidth: 640,
          imageHeight: 360,
          imageQuality: 60
        }).catch(() => null) : Promise.resolve(null),
        programName ? this.obs.call('GetSourceScreenshot', {
          sourceName: programName,
          imageFormat: 'jpg',
          imageWidth: 640,
          imageHeight: 360,
          imageQuality: 60
        }).catch(() => null) : Promise.resolve(null)
      ]);
      this.broadcast({
        e: 'obs-frames',
        preview: captures[0]?.imageData || '',
        program: captures[1]?.imageData || ''
      });
    } finally {
      this.capturing = false;
    }
  }

  async setPreviewScene(sceneName) {
    await this.obs.call('SetCurrentPreviewScene', { sceneName });
  }

  async setProgramScene(sceneName) {
    await this.obs.call('SetCurrentProgramScene', { sceneName });
  }

  async setStudioModeEnabled(enabled) {
    await this.obs.call('SetStudioModeEnabled', { studioModeEnabled: enabled });
  }

  async triggerTransition() {
    await this.obs.call('TriggerStudioModeTransition');
  }

  async getSceneItems(sceneName) {
    const result = await this.obs.call('GetSceneItemList', { sceneName });
    const sceneItems = Array.isArray(result.sceneItems) ? result.sceneItems : [];
    return [...sceneItems].sort((left, right) => {
      const leftIndex = Number.isInteger(left.sceneItemIndex) ? left.sceneItemIndex : -1;
      const rightIndex = Number.isInteger(right.sceneItemIndex) ? right.sceneItemIndex : -1;
      return rightIndex - leftIndex;
    });
  }

  async setSceneItemEnabled(sceneName, sceneItemId, enabled) {
    await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: enabled });
  }

  setReplayConfig(config) {
    this.replayConfig = {
      mediaSourceName: typeof config.mediaSourceName === 'string' ? config.mediaSourceName : '',
      replaySceneName: typeof config.replaySceneName === 'string' ? config.replaySceneName : '',
      autoSwitchScene: config.autoSwitchScene !== false,
      loadDelayMs: Math.min(30000, Math.max(0, Number(config.loadDelayMs) || 500)),
      replaySeconds: Math.min(3600, Math.max(1, Number(config.replaySeconds) || 60))
    };
  }

  async setReplayDuration(seconds) {
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');
    const replaySeconds = Math.min(3600, Math.max(1, Number(seconds) || 60));
    const wasActive = this.state.replayBufferActive;
    if (wasActive) await this.setReplayBufferActive(false);

    for (const category of ['SimpleOutput', 'AdvOut']) {
      await this.obs.call('SetProfileParameter', {
        parameterCategory: category,
        parameterName: 'RecRB',
        parameterValue: 'true'
      }).catch(() => {});
      await this.obs.call('SetProfileParameter', {
        parameterCategory: category,
        parameterName: 'RecRBTime',
        parameterValue: String(replaySeconds)
      });
    }

    if (wasActive) {
      await this.setReplayBufferActive(true).catch((error) => {
        console.warn(`Failed to restart replay buffer after duration change: ${error.message}`);
      });
    }
    this.replayConfig.replaySeconds = replaySeconds;
  }

  async setStreamActive(active) {
    await this.obs.call(active ? 'StartStream' : 'StopStream');
    await this.refreshStreamStatus();
  }

  async setReplayBufferActive(active) {
    await this.obs.call(active ? 'StartReplayBuffer' : 'StopReplayBuffer');
    await this.refreshReplayBufferStatus();
  }

  async saveReplayBuffer() {
    await this.obs.call('SaveReplayBuffer');
  }

  async refreshStreamStatus() {
    if (this.state.status !== 'connected') return;
    const result = await this.obs.call('GetStreamStatus');
    this.updateState({ streamActive: result.outputActive === true });
  }

  async refreshReplayBufferStatus() {
    if (this.state.status !== 'connected') return;
    const result = await this.obs.call('GetReplayBufferStatus');
    this.updateState({ replayBufferActive: result.outputActive === true });
  }

  async getReplayMediaSources() {
    const result = await this.obs.call('GetInputList');
    return (result.inputs || []).filter((input) => input.inputKind === 'ffmpeg_source');
  }

  async resolveReplayMediaSource() {
    let mediaSourceName = this.replayConfig.mediaSourceName;
    if (!mediaSourceName) {
      const mediaSources = await this.getReplayMediaSources();
      if (mediaSources.length === 1) mediaSourceName = mediaSources[0].inputName;
    }
    return mediaSourceName;
  }

  async getReplayMediaStatus() {
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');
    const mediaSourceName = await this.resolveReplayMediaSource();
    if (!mediaSourceName) return { loaded: false, sourceName: '', mediaState: 'none', duration: 0, cursor: 0 };
    const status = await this.obs.call('GetMediaInputStatus', { inputName: mediaSourceName });
    return {
      loaded: true,
      sourceName: mediaSourceName,
      mediaState: status.mediaState || 'none',
      duration: Math.max(0, Number(status.mediaDuration) || 0),
      cursor: Math.max(0, Number(status.mediaCursor) || 0)
    };
  }

  async seekReplayMedia(cursorMs) {
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');
    const mediaSourceName = await this.resolveReplayMediaSource();
    if (!mediaSourceName) throw new Error('Replay media source is not configured');
    const status = await this.obs.call('GetMediaInputStatus', { inputName: mediaSourceName });
    const duration = Math.max(0, Number(status.mediaDuration) || 0);
    const cursor = Math.min(duration, Math.max(0, Number(cursorMs) || 0));
    await this.obs.call('SetMediaInputCursor', {
      inputName: mediaSourceName,
      mediaCursor: cursor
    });
    return { loaded: true, sourceName: mediaSourceName, mediaState: status.mediaState || 'none', duration, cursor };
  }

  async triggerReplayMediaAction(action) {
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');
    const mediaSourceName = await this.resolveReplayMediaSource();
    if (!mediaSourceName) throw new Error('Replay media source is not configured');
    const actions = {
      play: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY',
      pause: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE',
      restart: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART',
      stop: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP'
    };
    const mediaAction = actions[action];
    if (!mediaAction) throw new Error('Unsupported replay media action');
    await this.obs.call('TriggerMediaInputAction', {
      inputName: mediaSourceName,
      mediaAction
    });
  }

  async triggerSaveAndAutoReplay() {
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');
    if (!this.state.replayBufferActive) throw new Error('Please start the replay buffer first');

    const savedReplayPath = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (typeof this.obs.off === 'function') this.obs.off('ReplayBufferSaved', onSaved);
        reject(new Error('Timed out waiting for replay buffer save'));
      }, 10000);
      const onSaved = (event) => {
        clearTimeout(timeout);
        resolve(event.savedReplayPath);
      };
      this.obs.once('ReplayBufferSaved', onSaved);
      this.saveReplayBuffer().catch((error) => {
        clearTimeout(timeout);
        if (typeof this.obs.off === 'function') this.obs.off('ReplayBufferSaved', onSaved);
        reject(error);
      });
    });

    const delayMs = this.replayConfig.loadDelayMs;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    let mediaSourceName = this.replayConfig.mediaSourceName;
    if (!mediaSourceName) {
      const mediaSources = await this.getReplayMediaSources();
      if (mediaSources.length === 1) mediaSourceName = mediaSources[0].inputName;
    }
    if (mediaSourceName) {
      await this.obs.call('SetInputSettings', {
        inputName: mediaSourceName,
        inputSettings: {
          local_file: savedReplayPath,
          restart_on_activate: true,
          looping: false,
          is_local_file: true,
          close_when_inactive: false
        }
      });
    }
    if (this.replayConfig.autoSwitchScene && this.replayConfig.replaySceneName) {
      await this.setProgramScene(this.replayConfig.replaySceneName);
    }
    this.broadcast({
      type: 'obs:replaySaved',
      savedReplayPath
    });
    return savedReplayPath;
  }

  async runMacro(macro) {
    if (!macro || typeof macro !== 'object') throw new Error('Macro is invalid');
    if (this.runningMacros.has(macro.id)) throw new Error('Macro is already running');
    if (this.state.status !== 'connected') throw new Error('OBS is not connected');

    this.runningMacros.add(macro.id);
    this.broadcast({
      type: 'obs:macroStatus',
      macroId: macro.id,
      running: true,
      error: ''
    });
    try {
      for (const step of Array.isArray(macro.steps) ? macro.steps : []) {
        if (!step || typeof step !== 'object') throw new Error('Macro step is invalid');
        switch (step.type) {
          case 'setPreviewScene':
            await this.setPreviewScene(String(step.sceneName || ''));
            break;
          case 'setProgramScene':
            await this.setProgramScene(String(step.sceneName || ''));
            break;
          case 'triggerTransition':
            await this.triggerTransition();
            break;
          case 'saveAndAutoReplay':
            await this.triggerSaveAndAutoReplay();
            break;
          case 'setSourceVisible': {
            if (!step.sceneName || !step.sourceName) throw new Error('Source visibility step needs a scene and source');
            const items = await this.getSceneItems(String(step.sceneName));
            const item = items.find((entry) => entry.sourceName === step.sourceName);
            if (!item) throw new Error(`Source not found: ${step.sourceName}`);
            await this.setSceneItemEnabled(String(step.sceneName), item.sceneItemId, step.visible !== false);
            break;
          }
          case 'delay': {
            const ms = Math.min(30000, Math.max(0, Number(step.ms) || 0));
            await new Promise((resolve) => setTimeout(resolve, ms));
            break;
          }
          default:
            throw new Error(`Unsupported macro step: ${step.type}`);
        }
      }
    } catch (error) {
      this.broadcast({
        type: 'obs:macroStatus',
        macroId: macro.id,
        running: false,
        error: error.message
      });
      throw error;
    } finally {
      this.runningMacros.delete(macro.id);
    }
    this.broadcast({
      type: 'obs:macroStatus',
      macroId: macro.id,
      running: false,
      error: ''
    });
  }
}

module.exports = { ObsBridge };
