const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { timingSafeEqual, randomBytes, createHash } = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const {
  applyArenaMessage,
  buildAudienceWebSocketUrl,
  buildBracketWebSocketUrl,
  buildMatchPlayWebSocketUrl,
  createArenaState
} = require('./arena-state');
const { ObsBridge } = require('./obs-bridge');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_FILE = path.join(ROOT, 'data.json');
const BACKUP_DIR = path.join(ROOT, 'backups');

function loadEnvFile() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.prototype.hasOwnProperty.call(process.env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    process.env[match[1]] = value;
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const AUTH_ENABLED = AUTH_PASSWORD.length > 0;
const CHEESY_ARENA_PROTOCOL = process.env.CHEESY_ARENA_PROTOCOL || 'ws';
const CHEESY_ARENA_DISPLAY_ID = process.env.CHEESY_ARENA_DISPLAY_ID || '';
const OBS_WS_URL = process.env.OBS_WS_URL || '';
const OBS_WS_PASSWORD = process.env.OBS_WS_PASSWORD || '';
const TBA_BRACKET_SYNC_URL = (process.env.TBA_BRACKET_SYNC_URL || '').trim();
const TBA_BRACKET_SYNC_SECRET = (process.env.TBA_BRACKET_SYNC_SECRET || '').trim();
const AUTH_SESSION_TTL = 8 * 60 * 60 * 1000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_TEAM_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_RANKINGS_BYTES = 2 * 1024 * 1024;
const MAX_BRACKET_SVG_BYTES = 5 * 1024 * 1024;
const MAX_ARENA_RESOURCE_BYTES = 5 * 1024 * 1024;
const MAX_TEAM_AVATAR_CACHE_BYTES = 32 * 1024 * 1024;
const TEAM_AVATAR_CACHE_TTL = 10 * 60 * 1000;
const MAX_TEAM_AVATAR_CACHE_ENTRIES = 256;
const TEAM_AVATAR_REQUEST_TIMEOUT = 3000;
const RANKINGS_REQUEST_TIMEOUT = 3000;
const BRACKET_REQUEST_TIMEOUT = 3000;
const ARENA_RESOURCE_REQUEST_TIMEOUT = 5000;
const BRACKET_SYNC_REQUEST_TIMEOUT = 5000;
const RANKING_BLANK_ECHO_TIMEOUT = 5000;
let lastSuccessfulBracketSyncHash = '';
const bracketSyncInFlight = new Set();
const MAX_WS_CLIENTS = 16;
const MAX_WS_MESSAGES_PER_SECOND = 20;
const TEAM_AVATAR_SOURCES = ['10.0.100.5', 'localhost'];
const AUDIENCE_MODES = new Set([
  'allianceSelection',
  'blank',
  'bracket',
  'intro',
  'logo',
  'logoLuma',
  'match',
  'ranking',
  'score',
  'sponsor',
  'timeout'
]);
const ARENA_IMAGE_REWRITES = new Map([
  ['/static/img/sponsors/bottom.png', '/assets/scoreboard/sponsor_bottom.png'],
  ['/static/img/blinds-logo.png', '/assets/scoreboard/nks_logo.png']
]);
const teamAvatarCache = new Map();
const teamAvatarRequests = new Map();
const authSessions = new Map();
const loginAttempts = new Map();
let teamAvatarCacheBytes = 0;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};

function normalizeObsReplayConfig(config) {
  if (!config || typeof config !== 'object') {
    return { mediaSourceName: '', replaySceneName: '', autoSwitchScene: true, loadDelayMs: 500, replaySeconds: 60 };
  }
  return {
    mediaSourceName: typeof config.mediaSourceName === 'string' ? config.mediaSourceName : '',
    replaySceneName: typeof config.replaySceneName === 'string' ? config.replaySceneName : '',
    autoSwitchScene: config.autoSwitchScene !== false,
    loadDelayMs: Math.min(30000, Math.max(0, Number(config.loadDelayMs) || 500)),
    replaySeconds: Math.min(3600, Math.max(1, Number(config.replaySeconds) || 60))
  };
}

function normalizeObsMacros(obsMacros) {
  if (!Array.isArray(obsMacros)) return [];
  return obsMacros.slice(0, 200).filter((macro) => macro && typeof macro === 'object').map((macro, index) => {
    const id = typeof macro.id === 'string' && macro.id ? macro.id : `macro_${Date.now()}_${index + 1}`;
    const label = typeof macro.label === 'string' ? macro.label.slice(0, 80) : `Macro ${index + 1}`;
    const color = /^#[0-9a-f]{6}$/i.test(String(macro.color || '')) ? String(macro.color) : '#e67e22';
    const steps = Array.isArray(macro.steps) ? macro.steps.slice(0, 100).map((step) => {
      if (!step || typeof step !== 'object') return { type: 'delay', ms: 0 };
      if (step.type === 'setPreviewScene' || step.type === 'setProgramScene') {
        return { type: step.type, sceneName: typeof step.sceneName === 'string' ? step.sceneName : '' };
      }
      if (step.type === 'triggerTransition') return { type: 'triggerTransition' };
      if (step.type === 'saveAndAutoReplay') return { type: 'saveAndAutoReplay' };
      if (step.type === 'setSourceVisible') {
        return {
          type: 'setSourceVisible',
          sceneName: typeof step.sceneName === 'string' ? step.sceneName : '',
          sourceName: typeof step.sourceName === 'string' ? step.sourceName : '',
          visible: step.visible !== false
        };
      }
      if (step.type === 'delay') {
        return { type: 'delay', ms: Math.min(30000, Math.max(0, Number(step.ms) || 0)) };
      }
      return { type: 'delay', ms: 0 };
    }) : [];
    return { id, label, color, steps };
  });
}

function normalizeSponsorSlides(sponsorSlides) {
  if (sponsorSlides === undefined) return [];
  if (!Array.isArray(sponsorSlides) || sponsorSlides.length > 100) {
    const error = new Error('Sponsor slides must be a list with no more than 100 entries');
    error.status = 400;
    throw error;
  }
  return sponsorSlides.map((slide, index) => {
    if (!slide || typeof slide !== 'object' || Array.isArray(slide)) {
      const error = new Error(`Sponsor slide ${index + 1} is invalid`);
      error.status = 400;
      throw error;
    }
    if (!['image', 'text'].includes(slide.type)) {
      const error = new Error(`Sponsor slide ${index + 1} must be an image or text`);
      error.status = 400;
      throw error;
    }

    const displayTimeSec = slide.displayTimeSec === undefined ? 10 : Number(slide.displayTimeSec);
    if (!Number.isInteger(displayTimeSec) || displayTimeSec < 1 || displayTimeSec > 600) {
      const error = new Error(`Sponsor slide ${index + 1} duration must be from 1 to 600 seconds`);
      error.status = 400;
      throw error;
    }

    let image = '';
    if (slide.type === 'image') {
      if (typeof slide.image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp|gif|svg)$/i.test(slide.image)) {
        const error = new Error(`Sponsor slide ${index + 1} needs a local image filename`);
        error.status = 400;
        throw error;
      }
      const imagePath = path.join(PUBLIC_DIR, 'assets', 'sponsor', slide.image);
      if (!fs.existsSync(imagePath) || !fs.statSync(imagePath).isFile()) {
        const error = new Error(`Sponsor image ${slide.image} was not found in public/assets/sponsor`);
        error.status = 400;
        throw error;
      }
      image = slide.image;
    }

    const textFields = ['line1', 'line2', 'subtitle'];
    const normalizedText = {};
    for (const field of textFields) {
      const value = slide[field] === undefined ? '' : slide[field];
      if (typeof value !== 'string' || value.length > 500) {
        const error = new Error(`Sponsor slide ${index + 1} ${field} must be text with at most 500 characters`);
        error.status = 400;
        throw error;
      }
      normalizedText[field] = value;
    }

    return {
      id: typeof slide.id === 'string' && slide.id ? slide.id : `s_${index + 1}`,
      type: slide.type,
      image,
      ...normalizedText,
      displayTimeSec
    };
  });
}

function loadData() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const ceremonies = Array.isArray(data.ceremonies)
      ? data.ceremonies
      : data.ceremony && (data.ceremony.title || data.ceremony.subtitle)
        ? [{ id: 'ceremony_legacy', title: data.ceremony.title || '', subtitle: data.ceremony.subtitle || '' }]
        : [];
    let sponsorSlides = [];
    try {
      sponsorSlides = normalizeSponsorSlides(data.sponsorSlides);
    } catch (error) {
      console.warn(`Failed to load Sponsor slides: ${error.message}`);
    }
    const normalizedData = {
      ...data,
      guests: Array.isArray(data.guests) ? data.guests : [],
      awards: Array.isArray(data.awards) ? data.awards : [],
      tickerLines: Array.isArray(data.tickerLines) ? data.tickerLines : [],
      sponsorSlides,
      obsMacros: normalizeObsMacros(data.obsMacros),
      obsReplayConfig: normalizeObsReplayConfig(data.obsReplayConfig),
      ceremonies: ceremonies.filter((item) => item && typeof item === 'object').map((item, index) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `ceremony_${index + 1}`,
        title: typeof item.title === 'string' ? item.title : '',
        subtitle: typeof item.subtitle === 'string' ? item.subtitle : ''
      }))
    };
    delete normalizedData.ceremony;
    return normalizedData;
  } catch (error) {
    console.warn(`Failed to load data.json: ${error.message}`);
    return {
      guests: [],
      awards: [],
      tickerLines: [],
      sponsorSlides: [],
      obsMacros: [],
      obsReplayConfig: normalizeObsReplayConfig(),
      ceremonies: []
    };
  }
}

let data = loadData();
let currentState = { t: 'n', i: '', s: 'idle' };
let tickerVisible = false;
let watermarkVisible = true;
let ceremonyVisible = false;
let activeCeremonyId = '';
let overlayPosition = null;
let audiencePosition = 'bottom';
let envelopeTimer = null;
let arenaState = createArenaState();
let arenaConnectionStatus = { status: 'not-configured' };
let arenaReconnectTimer = null;
let arenaReconnectDelay = 1000;
let arenaWebSocketUrls = [];
let arenaHostIndex = 0;
let bracketReconnectTimer = null;
let bracketReconnectDelay = 1000;
let bracketWebSocketUrls = [];
let bracketHostIndex = 0;
let bracketBackgroundSyncTimer = null;
let matchPlayReconnectTimer = null;
let matchPlayReconnectDelay = 1000;
let matchPlayWebSocketUrls = [];
let matchPlayHostIndex = 0;
let matchPlayWebSocket = null;
let matchPlayConnectionStatus = { status: 'not-configured' };
let localAudienceMode = null;
let pendingRankingBlankEcho = false;
let rankingBlankEchoTimer = null;
let audienceModeRequestSequence = 0;
const clients = new Set();

const webSockets = new WebSocketServer({
  noServer: true,
  maxPayload: 5 * 1024 * 1024,
  perMessageDeflate: false
});

function send(client, message) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
}

function clearPendingRankingBlankEcho() {
  pendingRankingBlankEcho = false;
  if (rankingBlankEchoTimer) {
    clearTimeout(rankingBlankEchoTimer);
    rankingBlankEchoTimer = null;
  }
}

function expectRankingBlankEcho() {
  clearPendingRankingBlankEcho();
  pendingRankingBlankEcho = true;
  rankingBlankEchoTimer = setTimeout(clearPendingRankingBlankEcho, RANKING_BLANK_ECHO_TIMEOUT);
}

function broadcast(message) {
  const payload = JSON.stringify(message);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}

const obsBridge = new ObsBridge({
  url: OBS_WS_URL,
  password: OBS_WS_PASSWORD,
  broadcast,
  replayConfig: normalizeObsReplayConfig(data.obsReplayConfig)
});

function updateArenaConnectionStatus(status) {
  arenaConnectionStatus = { status };
  broadcast({ e: 'arena-connection', ...arenaConnectionStatus });
}

function scheduleArenaReconnect() {
  if (arenaReconnectTimer || !arenaWebSocketUrls.length) return;
  updateArenaConnectionStatus('reconnecting');
  arenaReconnectTimer = setTimeout(() => {
    arenaReconnectTimer = null;
    connectCheesyArena();
  }, arenaReconnectDelay);
  arenaReconnectDelay = Math.min(arenaReconnectDelay * 2, 30000);
}

function connectCheesyArena() {
  if (!arenaWebSocketUrls.length) return;
  updateArenaConnectionStatus('connecting');
  let upstream;
  try {
    upstream = new WebSocket(arenaWebSocketUrls[arenaHostIndex], { handshakeTimeout: 10000 });
  } catch (error) {
    console.error(`Unable to connect to Cheesy Arena: ${error.message}`);
    arenaHostIndex = (arenaHostIndex + 1) % arenaWebSocketUrls.length;
    scheduleArenaReconnect();
    return;
  }

  upstream.on('open', () => {
    arenaReconnectDelay = 1000;
    updateArenaConnectionStatus('connected');
    console.log('Connected to Cheesy Arena audience display.');
  });
  upstream.on('message', (rawMessage) => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch (error) {
      console.warn(`Ignoring invalid Cheesy Arena WebSocket JSON: ${error.message}`);
      return;
    }

    const nextState = applyArenaMessage(arenaState, message);
    if (!nextState) return;
    arenaState = nextState;
    if (message.type === 'audienceDisplayMode') {
      if (pendingRankingBlankEcho && arenaState.audienceDisplayMode === 'blank') {
        clearPendingRankingBlankEcho();
        return;
      }
      clearPendingRankingBlankEcho();
      localAudienceMode = null;
      audienceModeRequestSequence += 1;
    }
    broadcast({ e: 'arena-event', t: message.type, d: arenaState[message.type] });
  });
  upstream.on('error', (error) => {
    console.warn(`Cheesy Arena WebSocket error: ${error.message}`);
  });
  upstream.on('close', () => {
    console.warn('Cheesy Arena WebSocket disconnected.');
    arenaHostIndex = (arenaHostIndex + 1) % arenaWebSocketUrls.length;
    scheduleArenaReconnect();
  });
}

function scheduleBracketReconnect() {
  if (bracketReconnectTimer || !bracketWebSocketUrls.length) return;
  bracketReconnectTimer = setTimeout(() => {
    bracketReconnectTimer = null;
    connectCheesyArenaBracket();
  }, bracketReconnectDelay);
  bracketReconnectDelay = Math.min(bracketReconnectDelay * 2, 30000);
}

function connectCheesyArenaBracket() {
  if (!bracketWebSocketUrls.length) return;
  bracketHostIndex = 0;

  function tryBracketSource(sourceIndex) {
    if (sourceIndex >= bracketWebSocketUrls.length) {
      scheduleBracketReconnect();
      return;
    }

    const url = bracketWebSocketUrls[sourceIndex];
    const hostName = TEAM_AVATAR_SOURCES[sourceIndex] || 'unknown';
    let upstream;
    let reachedOpen = false;
    let settled = false;

    try {
      upstream = new WebSocket(url, { handshakeTimeout: 3000 });
    } catch (error) {
      console.warn(`Cheesy Arena bracket WebSocket unavailable at ${hostName}: ${error.message}`);
      tryBracketSource(sourceIndex + 1);
      return;
    }

    upstream.on('open', () => {
      reachedOpen = true;
      settled = true;
      bracketReconnectDelay = 1000;
      console.log(`Connected to Cheesy Arena bracket display at ${hostName}.`);
      scheduleBracketBackgroundSync('current');
    });
    upstream.on('message', () => {
      broadcast({ e: 'bracket-refresh' });
      scheduleBracketBackgroundSync('current');
    });
    upstream.on('error', (error) => {
      if (!settled) {
        settled = true;
        console.warn(`Cheesy Arena bracket WebSocket unavailable at ${hostName}: ${error.message}`);
        tryBracketSource(sourceIndex + 1);
      }
    });
    upstream.on('close', () => {
      if (reachedOpen) {
        console.warn(`Cheesy Arena bracket WebSocket disconnected from ${hostName}.`);
        bracketHostIndex = 0;
        scheduleBracketReconnect();
      } else if (!settled) {
        settled = true;
        tryBracketSource(sourceIndex + 1);
      }
    });
  }

  tryBracketSource(0);
}

function updateMatchPlayConnectionStatus(status) {
  matchPlayConnectionStatus = { status };
  broadcast({ e: 'audience-matchplay-status', ...matchPlayConnectionStatus });
}

function scheduleMatchPlayReconnect() {
  if (matchPlayReconnectTimer || !matchPlayWebSocketUrls.length) return;
  updateMatchPlayConnectionStatus('reconnecting');
  matchPlayReconnectTimer = setTimeout(() => {
    matchPlayReconnectTimer = null;
    connectCheesyArenaMatchPlay();
  }, matchPlayReconnectDelay);
  matchPlayReconnectDelay = Math.min(matchPlayReconnectDelay * 2, 30000);
}

function connectCheesyArenaMatchPlay() {
  if (!matchPlayWebSocketUrls.length) return;
  updateMatchPlayConnectionStatus('connecting');
  let upstream;
  try {
    upstream = new WebSocket(matchPlayWebSocketUrls[matchPlayHostIndex], { handshakeTimeout: 10000 });
  } catch (error) {
    console.warn(`Unable to connect to Cheesy Arena Match Play: ${error.message}`);
    matchPlayHostIndex = (matchPlayHostIndex + 1) % matchPlayWebSocketUrls.length;
    scheduleMatchPlayReconnect();
    return;
  }

  upstream.on('open', () => {
    matchPlayWebSocket = upstream;
    matchPlayReconnectDelay = 1000;
    updateMatchPlayConnectionStatus('connected');
    console.log('Connected to Cheesy Arena Match Play.');
  });
  upstream.on('error', (error) => {
    console.warn(`Cheesy Arena Match Play WebSocket error: ${error.message}`);
  });
  upstream.on('close', () => {
    if (matchPlayWebSocket === upstream) matchPlayWebSocket = null;
    console.warn('Cheesy Arena Match Play WebSocket disconnected.');
    matchPlayHostIndex = (matchPlayHostIndex + 1) % matchPlayWebSocketUrls.length;
    scheduleMatchPlayReconnect();
  });
}

try {
  if (!CHEESY_ARENA_DISPLAY_ID.trim()) {
    throw new Error('CHEESY_ARENA_DISPLAY_ID is required');
  }
  arenaWebSocketUrls = TEAM_AVATAR_SOURCES.map((host) => (
    buildAudienceWebSocketUrl(CHEESY_ARENA_PROTOCOL, host, CHEESY_ARENA_DISPLAY_ID)
  ));
} catch (error) {
  arenaConnectionStatus = { status: 'not-configured' };
  console.warn(`Cheesy Arena connection is disabled: ${error.message}`);
}
try {
  bracketWebSocketUrls = TEAM_AVATAR_SOURCES.map((host) => (
    buildBracketWebSocketUrl(CHEESY_ARENA_PROTOCOL, host, CHEESY_ARENA_DISPLAY_ID)
  ));
} catch (error) {
  console.warn(`Cheesy Arena bracket WebSocket is disabled: ${error.message}`);
}
try {
  matchPlayWebSocketUrls = TEAM_AVATAR_SOURCES.map((host) => (
    buildMatchPlayWebSocketUrl(CHEESY_ARENA_PROTOCOL, host)
  ));
} catch (error) {
  updateMatchPlayConnectionStatus('not-configured');
  console.warn(`Cheesy Arena Match Play WebSocket is disabled: ${error.message}`);
}

function getItem(type, id) {
  const list = type === 'g' ? data.guests : type === 'a' ? data.awards : [];
  return list.find((item) => String(item.id) === String(id));
}

function setState(type, id = '', stage = 'idle') {
  if (envelopeTimer) {
    clearTimeout(envelopeTimer);
    envelopeTimer = null;
  }
  currentState = { t: type, i: id, s: stage };
  broadcast({ e: 's', ...currentState });
  if (ceremonyVisible) {
    ceremonyVisible = false;
    activeCeremonyId = '';
    broadcast({ e: 'c', v: 0, i: '' });
  }
  if (type === 'a' && stage === 'oe') {
    envelopeTimer = setTimeout(() => {
      if (currentState.t !== 'a' || currentState.i !== id || currentState.s !== 'oe') return;
      currentState = { t: 'a', i: id, s: 'sl' };
      broadcast({ e: 's', ...currentState });
    }, 1500);
  }
}

function jsonResponse(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(body));
}

function getCookie(request, name) {
  const cookies = String(request.headers.cookie || '').split(';');
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=');
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    return cookie.slice(separator + 1).trim();
  }
  return '';
}

function isAuthenticated(request) {
  const sessionId = getCookie(request, 'nks_session');
  const expiresAt = authSessions.get(sessionId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    authSessions.delete(sessionId);
    return false;
  }
  return true;
}

function clearExpiredSessions() {
  const now = Date.now();
  for (const [sessionId, expiresAt] of authSessions) {
    if (expiresAt <= now) authSessions.delete(sessionId);
  }
}

function getClientAddress(request) {
  return request.socket.remoteAddress || 'unknown';
}

function isLoginRateLimited(request) {
  const attempt = loginAttempts.get(getClientAddress(request));
  if (!attempt || attempt.resetAt <= Date.now()) {
    loginAttempts.delete(getClientAddress(request));
    return false;
  }
  return attempt.count >= 10;
}

function recordLoginFailure(request) {
  const address = getClientAddress(request);
  const attempt = loginAttempts.get(address);
  if (!attempt || attempt.resetAt <= Date.now()) {
    loginAttempts.set(address, { count: 1, resetAt: Date.now() + 15 * 60 * 1000 });
  } else {
    attempt.count += 1;
  }
}

function validateLoginPassword(password) {
  const supplied = Buffer.from(typeof password === 'string' ? password : '');
  const expected = Buffer.from(AUTH_PASSWORD);
  return expected.length > 0 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function setSessionCookie(response, request, sessionId) {
  const secure = request.socket.encrypted ? '; Secure' : '';
  response.setHeader('Set-Cookie', `nks_session=${sessionId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${AUTH_SESSION_TTL / 1000}${secure}`);
}

function sendLoginPage(response, nextPath) {
  response.writeHead(302, {
    Location: `/login?next=${encodeURIComponent(nextPath)}`,
    'Cache-Control': 'no-store'
  });
  response.end();
}

function fetchTeamAvatarFromHost(host, teamId) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: host,
      port: 8080,
      path: `/api/teams/${encodeURIComponent(teamId)}/avatar`,
      timeout: TEAM_AVATAR_REQUEST_TIMEOUT
    }, (upstream) => {
      const contentType = String(upstream.headers['content-type'] || '').split(';', 1)[0].toLowerCase();
      if (upstream.statusCode !== 200 || !/^image\/(?:png|jpeg|webp|gif|avif)$/.test(contentType)) {
        upstream.resume();
        reject(new Error(`Avatar source ${host} returned an invalid response`));
        return;
      }

      const chunks = [];
      let size = 0;
      upstream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_TEAM_AVATAR_BYTES) {
          request.destroy(new Error('Team avatar exceeds the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      upstream.on('end', () => {
        if (size === 0) {
          reject(new Error(`Avatar source ${host} returned an empty image`));
          return;
        }
        resolve({ body: Buffer.concat(chunks), contentType });
      });
      upstream.on('error', reject);
    });

    request.on('timeout', () => request.destroy(new Error(`Avatar source ${host} timed out`)));
    request.on('error', reject);
  });
}

function fetchRankingsFromHost(host) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: host,
      port: 8080,
      path: '/api/rankings',
      timeout: RANKINGS_REQUEST_TIMEOUT
    }, (upstream) => {
      const contentType = String(upstream.headers['content-type'] || '').split(';', 1)[0].toLowerCase();
      if (upstream.statusCode !== 200 || contentType !== 'application/json') {
        upstream.resume();
        reject(new Error(`Rankings source ${host} returned an invalid response`));
        return;
      }

      const chunks = [];
      let size = 0;
      upstream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RANKINGS_BYTES) {
          request.destroy(new Error('Rankings response exceeds the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      upstream.on('end', () => {
        try {
          const rankings = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!rankings || typeof rankings !== 'object' || !Array.isArray(rankings.Rankings)) {
            throw new Error('Rankings response has an invalid shape');
          }
          resolve(rankings);
        } catch (error) {
          reject(error);
        }
      });
      upstream.on('error', reject);
    });

    request.on('timeout', () => request.destroy(new Error(`Rankings source ${host} timed out`)));
    request.on('error', reject);
  });
}

async function loadRankings() {
  let lastError;
  for (const host of TEAM_AVATAR_SOURCES) {
    try {
      return await fetchRankingsFromHost(host);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No rankings source is available');
}

function fetchBracketSvgFromHost(host, activeMatch) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: host,
      port: 8080,
      path: `/api/bracket/svg?activeMatch=${activeMatch}`,
      timeout: BRACKET_REQUEST_TIMEOUT
    }, (upstream) => {
      const contentType = String(upstream.headers['content-type'] || '').split(';', 1)[0].toLowerCase();
      if (upstream.statusCode !== 200 || !/^(?:image\/svg\+xml|application\/xml|text\/xml|text\/plain)$/.test(contentType)) {
        upstream.resume();
        reject(new Error(`Bracket source ${host} returned an invalid response`));
        return;
      }

      const chunks = [];
      let size = 0;
      upstream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BRACKET_SVG_BYTES) {
          request.destroy(new Error('Bracket SVG exceeds the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      upstream.on('end', () => {
        const body = Buffer.concat(chunks);
        if (!/<svg(?:\s|>)/i.test(body.toString('utf8'))) {
          reject(new Error(`Bracket source ${host} returned invalid SVG`));
          return;
        }
        resolve(body);
      });
      upstream.on('error', reject);
    });

    request.on('timeout', () => request.destroy(new Error(`Bracket source ${host} timed out`)));
    request.on('error', reject);
  });
}

async function loadBracketSvg(activeMatch) {
  let lastError;
  for (const host of TEAM_AVATAR_SOURCES) {
    try {
      return await fetchBracketSvgFromHost(host, activeMatch);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No bracket source is available');
}

function fetchArenaResourceFromHost(host, resourcePath, contentTypePattern) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: host,
      port: 8080,
      path: resourcePath,
      timeout: ARENA_RESOURCE_REQUEST_TIMEOUT
    }, (upstream) => {
      const contentType = String(upstream.headers['content-type'] || '').split(';', 1)[0].toLowerCase();
      if (upstream.statusCode !== 200 || !contentTypePattern.test(contentType)) {
        upstream.resume();
        reject(new Error(`Arena resource source ${host} returned an invalid response`));
        return;
      }

      const declaredLength = Number(upstream.headers['content-length'] || 0);
      if (declaredLength > MAX_ARENA_RESOURCE_BYTES) {
        upstream.resume();
        reject(new Error('Arena resource exceeds the size limit'));
        return;
      }

      const chunks = [];
      let size = 0;
      upstream.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_ARENA_RESOURCE_BYTES) {
          request.destroy(new Error('Arena resource exceeds the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      upstream.on('end', () => resolve({
        body: Buffer.concat(chunks),
        contentType
      }));
      upstream.on('error', reject);
    });

    request.on('timeout', () => request.destroy(new Error(`Arena resource source ${host} timed out`)));
    request.on('error', reject);
  });
}

async function loadArenaResource(resourcePath, contentTypePattern) {
  let lastError;
  for (const host of TEAM_AVATAR_SOURCES) {
    try {
      return await fetchArenaResourceFromHost(host, resourcePath, contentTypePattern);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('No Arena resource source is available');
}

function rewriteArenaImageUrls(body) {
  return Buffer.from(body.toString('utf8').replace(
    /\/static\/img\/([A-Za-z0-9_./-]+)/g,
    (originalPath, imagePath) => {
      const knownPath = ARENA_IMAGE_REWRITES.get(originalPath);
      if (knownPath) return knownPath;
      const filename = path.posix.basename(imagePath);
      return `/assets/scoreboard/${/^[A-Za-z0-9_.-]+$/.test(filename) ? filename : 'nks_logo.png'}`;
    }
  ));
}

function loadSponsorSlides() {
  return data.sponsorSlides.map((slide) => ({
    Image: slide.type === 'image' ? `/assets/sponsor/${slide.image}` : '',
    DisplayTimeSec: slide.displayTimeSec,
    Line1: slide.line1,
    Line2: slide.line2,
    Subtitle: slide.subtitle
  }));
}

async function loadTeamAvatar(teamId) {
  const cached = teamAvatarCache.get(teamId);
  if (cached && cached.expiresAt > Date.now()) return cached;
  if (cached) {
    teamAvatarCache.delete(teamId);
    teamAvatarCacheBytes -= cached.body.length;
  }

  const pending = teamAvatarRequests.get(teamId);
  if (pending) return pending;

  const request = (async () => {
    let lastError;
    for (const host of TEAM_AVATAR_SOURCES) {
      try {
        const avatar = await fetchTeamAvatarFromHost(host, teamId);
        const cacheEntry = { ...avatar, expiresAt: Date.now() + TEAM_AVATAR_CACHE_TTL };
        const previousEntry = teamAvatarCache.get(teamId);
        if (previousEntry) teamAvatarCacheBytes -= previousEntry.body.length;
        teamAvatarCache.set(teamId, cacheEntry);
        teamAvatarCacheBytes += cacheEntry.body.length;
        while (teamAvatarCache.size > MAX_TEAM_AVATAR_CACHE_ENTRIES || teamAvatarCacheBytes > MAX_TEAM_AVATAR_CACHE_BYTES) {
          const oldestKey = teamAvatarCache.keys().next().value;
          const oldestEntry = teamAvatarCache.get(oldestKey);
          teamAvatarCache.delete(oldestKey);
          teamAvatarCacheBytes -= oldestEntry.body.length;
        }
        return cacheEntry;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('No team avatar source is available');
  })();

  teamAvatarRequests.set(teamId, request);
  try {
    return await request;
  } finally {
    teamAvatarRequests.delete(teamId);
  }
}

function warmTeamAvatarCache(awards) {
  const teamIds = new Set();
  for (const award of awards) {
    for (const teamId of String(award.winnerTeams || '').trim().split(/\s+/)) {
      if (/^[A-Za-z0-9_-]+$/.test(teamId)) teamIds.add(teamId);
    }
  }
  for (const teamId of teamIds) {
    loadTeamAvatar(teamId).catch((error) => {
      console.warn(`Failed to prefetch avatar for team ${teamId}: ${error.message}`);
    });
  }
}

function hasAllowedOrigin(request) {
  const origin = request.headers.origin;
  return Boolean(origin && (origin === `http://${request.headers.host}` || origin === `https://${request.headers.host}`));
}

function readRequestJson(request, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function requireExternalToken(request) {
  const expected = process.env.EXT_API_TOKEN;
  const supplied = request.headers['x-api-key'] || request.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!expected || !supplied) return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

function pushBracketSvgToCloud(svg, source) {
  return new Promise((resolve, reject) => {
    const svgText = Buffer.isBuffer(svg) ? svg.toString('utf8') : String(svg);
    if (!/<svg(?:\s|>)/i.test(svgText)) {
      reject(new Error('SVG must contain an <svg element'));
      return;
    }
    let target;
    try {
      target = new URL(TBA_BRACKET_SYNC_URL);
      if (!['http:', 'https:'].includes(target.protocol)) throw new Error('Unsupported bracket sync URL protocol');
      const normalizedPath = target.pathname.replace(/\/+$/, '');
      if (!normalizedPath || normalizedPath === '/') {
        target.pathname = '/api/bracket-svg';
      }
      target.search = '';
      target.hash = '';
    } catch (error) {
      reject(new Error('Invalid TBA_BRACKET_SYNC_URL'));
      return;
    }

    const payload = JSON.stringify({ svg: svgText, source });
    const transport = target.protocol === 'https:' ? https : http;
    const upstream = transport.request(target, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${TBA_BRACKET_SYNC_SECRET}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: BRACKET_SYNC_REQUEST_TIMEOUT
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size <= 4096) chunks.push(chunk);
      });
      response.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString('utf8').trim();
        if (response.statusCode >= 200 && response.statusCode < 300) {
          resolve();
        } else {
          const detail = responseBody ? `: ${responseBody.slice(0, 500)}` : '';
          reject(new Error(`Cloud returned HTTP ${response.statusCode || 0}${detail}`));
        }
      });
    });
    upstream.on('timeout', () => upstream.destroy(new Error('Bracket sync timed out')));
    upstream.on('error', reject);
    upstream.end(payload);
  });
}

async function syncBracketSvgInBackground(activeMatch = 'current') {
  if (!TBA_BRACKET_SYNC_URL || !TBA_BRACKET_SYNC_SECRET) return;
  try {
    const svg = await loadBracketSvg(activeMatch);
    const hash = createHash('sha256').update(svg, 'utf8').digest('hex');
    if (hash === lastSuccessfulBracketSyncHash || bracketSyncInFlight.has(hash)) return;

    bracketSyncInFlight.add(hash);
    try {
      await pushBracketSvgToCloud(svg, 'server');
      lastSuccessfulBracketSyncHash = hash;
      console.log('[BracketSync] Pushed to cloud (source: server)');
    } finally {
      bracketSyncInFlight.delete(hash);
    }
  } catch (error) {
    console.warn(`[BracketSync] Failed (source: server): ${error.message}`);
  }
}

function scheduleBracketBackgroundSync(activeMatch = 'current') {
  if (!TBA_BRACKET_SYNC_URL || !TBA_BRACKET_SYNC_SECRET) return;
  if (bracketBackgroundSyncTimer) clearTimeout(bracketBackgroundSyncTimer);
  bracketBackgroundSyncTimer = setTimeout(() => {
    bracketBackgroundSyncTimer = null;
    syncBracketSvgInBackground(activeMatch).catch(() => {});
  }, 600);
}

function createBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..+/, '');
  let filename = `data-${timestamp}.json`;
  let suffix = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, filename))) {
    filename = `data-${timestamp}-${String(suffix).padStart(3, '0')}.json`;
    suffix += 1;
  }
  fs.writeFileSync(path.join(BACKUP_DIR, filename), JSON.stringify(data, null, 2));
  return filename;
}

function handleExternalTrigger(request, response, pathname) {
  if (!requireExternalToken(request)) {
    jsonResponse(response, 401, { error: 'External trigger API is disabled or unauthorized' });
    return;
  }
  readRequestJson(request).then((body) => {
    if (pathname === '/api/v1/trigger/clear') {
      setState('n');
      jsonResponse(response, 200, { success: true });
      return;
    }
    if (pathname === '/api/v1/trigger/guest') {
      if (!getItem('g', body.id)) return jsonResponse(response, 404, { error: 'Guest ID not found' });
      setState('g', String(body.id), 'showing');
      jsonResponse(response, 200, { success: true });
      return;
    }
    const awardRoute = pathname.match(/^\/api\/v1\/trigger\/award\/(envelope|lower-third)$/);
    if (awardRoute) {
      if (!getItem('a', body.id)) return jsonResponse(response, 404, { error: 'Award ID not found' });
      setState('a', String(body.id), awardRoute[1] === 'envelope' ? 'oe' : 'sl');
      jsonResponse(response, 200, { success: true });
      return;
    }
    jsonResponse(response, 404, { error: 'Unknown trigger endpoint' });
  }).catch((error) => {
    jsonResponse(response, error.status || 400, { error: error.message });
  });
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (request.method === 'POST' && pathname === '/api/auth/login') {
    if (!hasAllowedOrigin(request)) {
      jsonResponse(response, 403, { error: 'Cross-origin request rejected' });
      return;
    }
    if (!AUTH_ENABLED) {
      jsonResponse(response, 503, { error: 'Server password is not configured' });
      return;
    }
    if (isLoginRateLimited(request)) {
      jsonResponse(response, 429, { error: 'Too many login attempts. Try again later.' });
      return;
    }
    let body;
    try {
      body = await readRequestJson(request);
    } catch (error) {
      jsonResponse(response, error.status || 400, { error: error.message });
      return;
    }
    if (!validateLoginPassword(body.password)) {
      recordLoginFailure(request);
      jsonResponse(response, 401, { error: '密碼錯誤，請再試一次。' });
      return;
    }
    loginAttempts.delete(getClientAddress(request));
    clearExpiredSessions();
    const sessionId = randomBytes(32).toString('base64url');
    authSessions.set(sessionId, Date.now() + AUTH_SESSION_TTL);
    setSessionCookie(response, request, sessionId);
    jsonResponse(response, 200, { success: true });
    return;
  }

  const protectedPagePaths = new Map([
    ['/', '/ctrl'],
    ['/ctrl', '/ctrl'],
    ['/ctrl.html', '/ctrl'],
    ['/buttons', '/buttons'],
    ['/buttons.html', '/buttons'],
    ['/obs', '/obs'],
    ['/obs.html', '/obs'],
    ['/audience-controls', '/audience-controls'],
    ['/audience-controls.html', '/audience-controls'],
    ['/mc', '/mc'],
    ['/mc.html', '/mc']
  ]);
  if (request.method === 'GET' || request.method === 'HEAD') {
    const protectedPath = protectedPagePaths.get(pathname);
    if (protectedPath && AUTH_ENABLED && !isAuthenticated(request)) {
      sendLoginPage(response, protectedPath);
      return;
    }
  }

  if (request.method === 'POST' && ['/api/data', '/api/save', '/api/backup', '/api/obs/macros', '/api/obs/replay-config'].includes(pathname) && !hasAllowedOrigin(request)) {
    jsonResponse(response, 403, { error: 'Cross-origin request rejected' });
    return;
  }
  if (request.method === 'POST' && ['/api/data', '/api/save', '/api/backup', '/api/obs/macros', '/api/obs/replay-config'].includes(pathname) && AUTH_ENABLED && !isAuthenticated(request)) {
    jsonResponse(response, 401, { error: 'Authentication required' });
    return;
  }

  if (request.method === 'POST' && pathname === '/api/internal/bracket-sync') {
    const origin = request.headers.origin;
    if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) {
      jsonResponse(response, 403, { error: 'Cross-origin request rejected' });
      return;
    }
    let body;
    try {
      body = await readRequestJson(request, MAX_BRACKET_SVG_BYTES);
    } catch (error) {
      jsonResponse(response, error.status || 400, { error: error.message });
      return;
    }
    if (typeof body.svg !== 'string' || !body.svg.trim()) {
      jsonResponse(response, 400, { error: 'SVG content is required' });
      return;
    }
    if (typeof body.source !== 'string' || !body.source.trim() || body.source.length > 100) {
      jsonResponse(response, 400, { error: 'Valid source is required' });
      return;
    }

    if (!TBA_BRACKET_SYNC_URL || !TBA_BRACKET_SYNC_SECRET) {
      jsonResponse(response, 200, { ok: true, skipped: true });
      return;
    }

    const source = body.source.trim();
    const hash = createHash('sha256').update(body.svg, 'utf8').digest('hex');
    if (hash === lastSuccessfulBracketSyncHash) {
      jsonResponse(response, 200, { ok: true, skipped: true });
      return;
    }
    if (bracketSyncInFlight.has(hash)) {
      jsonResponse(response, 200, { ok: true, skipped: true });
      return;
    }

    bracketSyncInFlight.add(hash);
    try {
      await pushBracketSvgToCloud(body.svg, source);
      lastSuccessfulBracketSyncHash = hash;
      console.log(`[BracketSync] Pushed to cloud (source: ${source})`);
      jsonResponse(response, 200, { ok: true, skipped: false });
    } catch (error) {
      console.warn(`[BracketSync] Failed (source: ${source}): ${error.message}`);
      jsonResponse(response, 502, { ok: false, error: 'Cloud bracket sync failed' });
    } finally {
      bracketSyncInFlight.delete(hash);
    }
    return;
  }

  if (request.method === 'GET' && pathname === '/api/data') {
    jsonResponse(response, 200, data);
    return;
  }
  if (request.method === 'POST' && pathname === '/api/obs/macros') {
    try {
      const body = await readRequestJson(request);
      data = {
        ...data,
        obsMacros: normalizeObsMacros(body.obsMacros)
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
      broadcast({ e: 'd', d: data });
      broadcast({ type: 'obs:macrosUpdated', macros: data.obsMacros });
      jsonResponse(response, 200, { success: true, macros: data.obsMacros });
    } catch (error) {
      jsonResponse(response, error.status || 500, { error: error.message });
    }
    return;
  }
  if (request.method === 'POST' && pathname === '/api/obs/replay-config') {
    try {
      const body = await readRequestJson(request);
      data = {
        ...data,
        obsReplayConfig: normalizeObsReplayConfig(body)
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
      obsBridge.setReplayConfig(data.obsReplayConfig);
      await obsBridge.setReplayDuration(data.obsReplayConfig.replaySeconds).catch((error) => {
        console.warn(`Failed to apply replay duration: ${error.message}`);
      });
      broadcast({ type: 'obs:replayConfigUpdated', config: data.obsReplayConfig });
      jsonResponse(response, 200, { success: true, config: data.obsReplayConfig });
    } catch (error) {
      jsonResponse(response, error.status || 500, { error: error.message });
    }
    return;
  }
  if (request.method === 'POST' && pathname === '/api/data') {
    try {
      const nextData = await readRequestJson(request);
      if (!nextData || typeof nextData !== 'object' || Array.isArray(nextData)) {
        jsonResponse(response, 400, { error: 'Data must be an object' });
        return;
      }
      data = {
        ...nextData,
        guests: Array.isArray(nextData.guests) ? nextData.guests : [],
        awards: Array.isArray(nextData.awards) ? nextData.awards : [],
        tickerLines: Array.isArray(nextData.tickerLines) ? nextData.tickerLines : [],
        sponsorSlides: normalizeSponsorSlides(nextData.sponsorSlides),
        obsMacros: normalizeObsMacros(nextData.obsMacros),
        obsReplayConfig: normalizeObsReplayConfig(nextData.obsReplayConfig),
        ceremonies: Array.isArray(nextData.ceremonies) ? nextData.ceremonies
          .filter((item) => item && typeof item === 'object')
          .map((item, index) => ({
            id: typeof item.id === 'string' && item.id ? item.id : `ceremony_${index + 1}`,
            title: typeof item.title === 'string' ? item.title : '',
            subtitle: typeof item.subtitle === 'string' ? item.subtitle : ''
          }))
          : nextData.ceremony && (nextData.ceremony.title || nextData.ceremony.subtitle)
            ? [{ id: 'ceremony_legacy', title: String(nextData.ceremony.title || ''), subtitle: String(nextData.ceremony.subtitle || '') }]
            : []
      };
      delete data.ceremony;
      obsBridge.setReplayConfig(data.obsReplayConfig);
      if (ceremonyVisible && !data.ceremonies.some((item) => item.id === activeCeremonyId)) {
        ceremonyVisible = false;
        activeCeremonyId = '';
        broadcast({ e: 'c', v: 0, i: '' });
      }
      warmTeamAvatarCache(data.awards);
      broadcast({ e: 'd', d: data });
      jsonResponse(response, 200, { success: true, saved: false });
    } catch (error) {
      jsonResponse(response, error.status || 400, { error: error.message });
    }
    return;
  }
  if (request.method === 'POST' && pathname === '/api/save') {
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
      jsonResponse(response, 200, { success: true });
    } catch (error) {
      jsonResponse(response, 500, { error: 'Failed to save data' });
    }
    return;
  }
  if (request.method === 'POST' && pathname === '/api/backup') {
    try {
      jsonResponse(response, 200, { success: true, filename: createBackup() });
    } catch (error) {
      jsonResponse(response, 500, { error: 'Failed to create backup' });
    }
    return;
  }
  if (request.method === 'GET' && pathname === '/api/state') {
    jsonResponse(response, 200, currentState);
    return;
  }
  const teamAvatarRoute = pathname.match(/^\/api\/teams\/([A-Za-z0-9_-]+)\/avatar$/);
  if (request.method === 'GET' && pathname === '/api/rankings') {
    try {
      jsonResponse(response, 200, await loadRankings());
    } catch (error) {
      console.warn(`Failed to load rankings: ${error.message}`);
      jsonResponse(response, 502, { error: 'Rankings are unavailable' });
    }
    return;
  }
  if (request.method === 'GET' && pathname === '/api/alliances') {
    try {
      const resource = await loadArenaResource('/api/alliances', /^application\/json$/);
      const alliances = JSON.parse(resource.body.toString('utf8'));
      if (!Array.isArray(alliances)) throw new Error('Alliance response is not a list');
      jsonResponse(response, 200, alliances);
    } catch (error) {
      console.warn(`Failed to load alliances: ${error.message}`);
      jsonResponse(response, 502, { error: 'Alliance data is unavailable' });
    }
    return;
  }
  if (request.method === 'GET' && pathname === '/api/pit-display/queueing/matches') {
    try {
      const queueingMatches = await loadArenaResource('/displays/queueing/match_load', /^text\/html$/);
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': queueingMatches.body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(queueingMatches.body);
    } catch (error) {
      console.warn(`Failed to load queueing matches: ${error.message}`);
      jsonResponse(response, 502, { error: 'Queueing matches are unavailable' });
    }
    return;
  }
  if (request.method === 'GET' && pathname === '/api/sponsor_slides') {
    jsonResponse(response, 200, loadSponsorSlides());
    return;
  }
  if (request.method === 'GET' && pathname === '/api/bracket/svg') {
    try {
      const activeMatch = url.searchParams.get('activeMatch') || 'current';
      if (!['current', 'saved'].includes(activeMatch)) {
        jsonResponse(response, 400, { error: 'Invalid activeMatch value' });
        return;
      }
      const svg = await loadBracketSvg(activeMatch);
      response.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Length': svg.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(svg);
    } catch (error) {
      console.warn(`Failed to load bracket SVG: ${error.message}`);
      jsonResponse(response, 502, { error: 'Bracket is unavailable' });
    }
    return;
  }
  if (['GET', 'HEAD'].includes(request.method) && pathname.startsWith('/static/')) {
    const resourceMatch = pathname.match(/^\/static\/(css|js|fonts|audio)\/[A-Za-z0-9_./-]+$/);
    if (!resourceMatch || pathname.split('/').some((part) => part === '.' || part === '..')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }

    const resourceKind = resourceMatch[1] === 'css' && /\/fonts\//.test(pathname)
      ? 'fonts'
      : resourceMatch[1];
    const contentTypePatterns = {
      css: /^text\/css$/,
      js: /^(?:application|text)\/(?:javascript|ecmascript)$/,
      fonts: /^(?:font\/|application\/(?:font|vnd\.ms-fontobject))/,
      audio: /^audio\//
    };
    try {
      const resourcePath = `${pathname}${url.search}`;
      const resource = await loadArenaResource(resourcePath, contentTypePatterns[resourceKind]);
      const body = ['css', 'js'].includes(resourceKind)
        ? rewriteArenaImageUrls(resource.body)
        : resource.body;
      response.writeHead(200, {
        'Content-Type': resource.contentType,
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      console.warn(`Failed to load Arena resource ${pathname}: ${error.message}`);
      jsonResponse(response, 502, { error: 'Arena resource is unavailable' });
    }
    return;
  }
  if (request.method === 'GET' && teamAvatarRoute) {
    try {
      const avatar = await loadTeamAvatar(teamAvatarRoute[1]);
      response.writeHead(200, {
        'Content-Type': avatar.contentType,
        'Content-Length': avatar.body.length,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(avatar.body);
    } catch (error) {
      console.warn(`Failed to load avatar for team ${teamAvatarRoute[1]}: ${error.message}`);
      jsonResponse(response, 502, { error: 'Team avatar is unavailable' });
    }
    return;
  }
  if (request.method === 'POST' && pathname.startsWith('/api/v1/trigger/')) {
    handleExternalTrigger(request, response, pathname);
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    jsonResponse(response, 405, { error: 'Method not allowed' });
    return;
  }

  if (/^\/pit-display\/(?:practice|qualification|playoff)\.html$/.test(pathname)) {
    response.writeHead(404, { 'Cache-Control': 'no-store' });
    response.end('Not found');
    return;
  }

  const routeFiles = {
    '/': 'ctrl.html',
    '/ctrl': 'ctrl.html',
    '/buttons': 'buttons.html',
    '/obs': 'obs.html',
    '/audience-controls': 'audience-controls.html',
    '/login': 'login.html',
    '/overlay': 'overlay.html',
    '/audience': 'audience.html',
    '/pit-display': 'pit-display/index.html',
    '/mc': 'mc.html'
  };
  const pitDisplayView = pathname === '/pit-display' ? url.searchParams.get('view') : '';
  const relativePath = ['practice', 'qualification', 'playoff'].includes(pitDisplayView)
    ? `pit-display/${pitDisplayView}.html`
    : routeFiles[pathname] || pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relativePath);
  if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`) && filePath !== path.join(PUBLIC_DIR, 'ctrl.html')) {
    response.writeHead(403);
    response.end();
    return;
  }

  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }
    const extension = path.extname(filePath).toLowerCase();
    const isAsset = pathname.startsWith('/assets/');
    const isVersionStableAsset = /^\/assets\/(Bold|Light)\.ttf$/.test(pathname);
    const isSvgAsset = extension === '.svg';
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
      'Content-Length': stats.size,
      'Cache-Control': isVersionStableAsset ? 'public, max-age=31536000, immutable' : isSvgAsset ? 'no-cache' : isAsset ? 'public, max-age=300' : 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  });
}

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    if (!response.headersSent) jsonResponse(response, 500, { error: 'Internal server error' });
  });
});
server.maxConnections = 64;
server.headersTimeout = 5000;
server.requestTimeout = 10000;
server.keepAliveTimeout = 5000;

server.on('upgrade', (request, socket, head) => {
  let pathname;
  try {
    pathname = new URL(request.url, 'http://localhost').pathname;
  } catch (error) {
    socket.destroy();
    return;
  }
  if (pathname !== '/ws' || !request.headers.origin || !hasAllowedOrigin(request) || clients.size >= MAX_WS_CLIENTS) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  webSockets.handleUpgrade(request, socket, head, (client) => webSockets.emit('connection', client, request));
});

webSockets.on('connection', (client, request) => {
  clients.add(client);
  client.obsPreview = false;
  let messageWindowStart = Date.now();
  let messageCount = 0;
  send(client, { e: 's', ...currentState });
  send(client, { e: 'k', v: tickerVisible ? 1 : 0 });
  send(client, { e: 'w', v: watermarkVisible ? 1 : 0 });
  send(client, { e: 'p', v: overlayPosition });
  send(client, { e: 'audience-position', v: audiencePosition });
  send(client, { e: 'c', v: ceremonyVisible ? 1 : 0, i: activeCeremonyId });
  send(client, { e: 'arena-snapshot', d: arenaState });
  if (localAudienceMode === 'ranking') send(client, { e: 'audience-local-mode', mode: localAudienceMode });
  send(client, { e: 'arena-connection', ...arenaConnectionStatus });
  send(client, { e: 'audience-matchplay-status', ...matchPlayConnectionStatus });
  send(client, { e: 'obs-state', d: obsBridge.getState() });
  send(client, { type: 'obs:replayConfigUpdated', config: data.obsReplayConfig });
  client.on('message', (rawMessage) => {
    if (AUTH_ENABLED && !isAuthenticated(request)) return;
    const now = Date.now();
    if (now - messageWindowStart >= 1000) {
      messageWindowStart = now;
      messageCount = 0;
    }
    messageCount += 1;
    if (messageCount > MAX_WS_MESSAGES_PER_SECOND) {
      client.close(1008, 'Rate limit exceeded');
      return;
    }
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch (error) {
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (message.type === 'obs:setStream' || message.e === 'obs-set-stream') {
      const active = message.active === true;
      obsBridge.setStreamActive(active).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:setReplayBuffer' || message.e === 'obs-set-replay-buffer') {
      const active = message.active === true;
      send(client, { type: 'obs:replayCommandAccepted', active });
      obsBridge.setReplayBufferActive(active).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:saveReplay' || message.e === 'obs-save-replay') {
      if (!obsBridge.getState().replayBufferActive) {
        send(client, { e: 'obs-command-error', message: 'Please start the replay buffer first' });
        return;
      }
      obsBridge.saveReplayBuffer().then(() => {
        send(client, { type: 'obs:replaySaveRequested' });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:saveAndAutoReplay' || message.e === 'obs-save-auto-replay') {
      obsBridge.triggerSaveAndAutoReplay().catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:getReplayMediaSources' || message.e === 'obs-get-replay-media') {
      obsBridge.getReplayMediaSources().then((inputs) => {
        send(client, { type: 'obs:replayMediaSources', inputs });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:getReplayMediaStatus' || message.e === 'obs-get-replay-status') {
      obsBridge.getReplayMediaStatus().then((status) => {
        send(client, { type: 'obs:replayMediaStatus', ...status });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:seekReplayMedia' || message.e === 'obs-seek-replay') {
      const cursor = Number(message.cursorMs);
      if (!Number.isFinite(cursor)) {
        send(client, { e: 'obs-command-error', message: 'Invalid replay cursor' });
        return;
      }
      obsBridge.seekReplayMedia(cursor).then((status) => {
        broadcast({ type: 'obs:replayMediaStatus', ...status });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:replayMediaAction' || message.e === 'obs-replay-action') {
      const action = String(message.action || '');
      obsBridge.triggerReplayMediaAction(action).then(() => {
        return obsBridge.getReplayMediaStatus();
      }).then((status) => {
        broadcast({ type: 'obs:replayMediaStatus', ...status });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.type === 'obs:runMacro' || message.e === 'obs:runMacro') {
      const macroId = String(message.macroId || '');
      const macro = data.obsMacros.find((item) => item.id === macroId);
      if (!macro) {
        send(client, { type: 'obs:macroStatus', macroId, running: false, error: 'Macro not found' });
        return;
      }
      obsBridge.runMacro(macro).catch((error) => {
        send(client, { type: 'obs:macroStatus', macroId, running: false, error: error.message });
      });
      return;
    }
    if (message.e === 'obs-preview') {
      client.obsPreview = message.v === 1;
      let previewCount = 0;
      for (const currentClient of clients) {
        if (currentClient.obsPreview) previewCount += 1;
      }
      obsBridge.setPreviewActive(previewCount > 0);
      return;
    }
    if (message.e === 'obs-set-preview' && typeof message.scene === 'string') {
      obsBridge.setPreviewScene(message.scene).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'obs-set-program' && typeof message.scene === 'string') {
      obsBridge.setProgramScene(message.scene).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'obs-set-studio' && typeof message.enabled === 'boolean') {
      obsBridge.setStudioModeEnabled(message.enabled).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'obs-transition') {
      obsBridge.triggerTransition().catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'obs-get-items' && typeof message.scene === 'string') {
      obsBridge.getSceneItems(message.scene).then((items) => {
        send(client, { e: 'obs-items', scene: message.scene, items });
      }).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'obs-set-item'
      && typeof message.scene === 'string'
      && Number.isInteger(message.id)
      && typeof message.enabled === 'boolean') {
      obsBridge.setSceneItemEnabled(message.scene, message.id, message.enabled).catch((error) => {
        send(client, { e: 'obs-command-error', message: error.message });
      });
      return;
    }
    if (message.e === 'audience-set-mode') {
      if (!AUDIENCE_MODES.has(message.mode)) {
        send(client, { e: 'audience-command-error', message: 'Unsupported audience display mode.' });
        return;
      }
      if (!matchPlayWebSocket || matchPlayWebSocket.readyState !== WebSocket.OPEN) {
        send(client, { e: 'audience-command-error', message: 'Cheesy Arena Match Play is not connected.' });
        return;
      }
      const requestedMode = message.mode;
      const arenaMode = requestedMode === 'ranking' ? 'blank' : requestedMode;
      const requestSequence = ++audienceModeRequestSequence;
      if (requestedMode === 'ranking') expectRankingBlankEcho();
      matchPlayWebSocket.send(JSON.stringify({ type: 'setAudienceDisplay', data: arenaMode }), (error) => {
        if (error) {
          if (requestedMode === 'ranking' && requestSequence === audienceModeRequestSequence) {
            clearPendingRankingBlankEcho();
          }
          console.warn(`Failed to send audience display mode: ${error.message}`);
          send(client, { e: 'audience-command-error', message: 'Failed to send the audience display mode.' });
          return;
        }
        if (requestSequence !== audienceModeRequestSequence) {
          send(client, { e: 'audience-command-accepted', mode: requestedMode });
          return;
        }
        if (requestedMode === 'ranking') {
          localAudienceMode = 'ranking';
        } else {
          clearPendingRankingBlankEcho();
          localAudienceMode = null;
        }
        broadcast({ e: 'audience-local-mode', mode: requestedMode });
        send(client, { e: 'audience-command-accepted', mode: requestedMode });
      });
      return;
    }
    if (message.e === 't') {
      if (message.t === 'n') {
        setState('n');
        if (message.clearTicker === true) {
          tickerVisible = false;
          broadcast({ e: 'k', v: 0 });
        }
      } else if (message.t === 'g' && getItem('g', message.i)) {
        setState('g', String(message.i), 'showing');
      } else if (message.t === 'a' && getItem('a', message.i) && ['oe', 'sl', 'pv'].includes(message.s)) {
        setState('a', String(message.i), message.s);
      }
      return;
    }
    if (message.e === 'k') {
      tickerVisible = message.v === 1;
      broadcast({ e: 'k', v: tickerVisible ? 1 : 0 });
      return;
    }
    if (message.e === 'w') {
      watermarkVisible = message.v === 1;
      broadcast({ e: 'w', v: watermarkVisible ? 1 : 0 });
      return;
    }
    if (message.e === 'p' && (message.v === 'top' || message.v === 'bottom')) {
      overlayPosition = message.v;
      broadcast({ e: 'p', v: overlayPosition });
      return;
    }
    if (message.e === 'audience-position' && (message.v === 'top' || message.v === 'bottom')) {
      audiencePosition = message.v;
      broadcast({ e: 'audience-position', v: audiencePosition });
      return;
    }
    if (message.e === 'c' && message.v === 0) {
      ceremonyVisible = false;
      activeCeremonyId = '';
      broadcast({ e: 'c', v: 0, i: '' });
      return;
    }
    if (message.e === 'c' && message.v === 1) {
      const ceremony = data.ceremonies.find((item) => item.id === String(message.i));
      if (!ceremony) return;
      if (currentState.t !== 'n' || currentState.s !== 'idle') setState('n');
      ceremonyVisible = true;
      activeCeremonyId = ceremony.id;
      broadcast({ e: 'c', v: 1, i: activeCeremonyId });
    }
  });
  client.on('close', () => {
    clients.delete(client);
    let previewCount = 0;
    for (const currentClient of clients) {
      if (currentClient.obsPreview) previewCount += 1;
    }
    obsBridge.setPreviewActive(previewCount > 0);
  });
  client.on('error', () => clients.delete(client));
});

function getLocalIP() {
  for (const [name, interfaces] of Object.entries(os.networkInterfaces())) {
    const lowerName = name.toLowerCase();
    if (['radmin', 'tailscale', 'zerotier', 'vmware', 'virtual', 'vethernet', 'wsl'].some((adapter) => lowerName.includes(adapter))) continue;
    for (const iface of interfaces || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const octets = iface.address.split('.').map(Number);
      if (octets[0] === 192 && octets[1] === 168) return iface.address;
      if (octets[0] === 10) return iface.address;
      if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return iface.address;
    }
  }
  return '127.0.0.1';
}

server.listen(PORT, '0.0.0.0', () => {
  const localIP = getLocalIP();
  if (AUTH_ENABLED) {
    console.log('Password protection is enabled for /ctrl, /buttons, /obs, /audience-controls and /mc.');
  } else {
    console.log('AUTH_PASSWORD is empty; /ctrl, /buttons, /obs, /audience-controls and /mc are open without login.');
  }
  warmTeamAvatarCache(data.awards);
  console.log(`FRC award relay ready at http://${localIP}:${PORT}`);
  console.log(`Control: http://${localIP}:${PORT}/ctrl`);
  console.log(`Button control: http://${localIP}:${PORT}/buttons`);
  console.log(`Audience controls: http://${localIP}:${PORT}/audience-controls`);
  console.log(`Overlay: http://${localIP}:${PORT}/overlay`);
  console.log(`Audience: http://${localIP}:${PORT}/audience`);
  console.log(`Pit display: http://${localIP}:${PORT}/pit-display`);
  console.log(`MC: http://${localIP}:${PORT}/mc`);
  console.log(`OBS control: http://${localIP}:${PORT}/obs`);
  obsBridge.start();
  connectCheesyArena();
  connectCheesyArenaBracket();
  connectCheesyArenaMatchPlay();
});