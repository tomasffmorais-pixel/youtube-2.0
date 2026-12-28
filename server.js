const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const INDEX_FILE = path.join(__dirname, 'index.html');
let youtubePromise = null;
let providerStatus = 'a iniciar';
let activeSearchProvider = 'YouTube.js';
const searchSessions = new Map();
const channelSessions = new Map();
const liveNowSessions = new Map();

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(body);
}
function sendJson(res, status, value, hasNext = false, cacheControl = 'no-store') {
  const body = Buffer.from(JSON.stringify(value));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-PlayHub-Instance, X-PlayHub-Has-Next');
  res.setHeader('X-PlayHub-Instance', activeSearchProvider);
  res.setHeader('X-PlayHub-Has-Next', hasNext ? 'true' : 'false');
  const accept = String(res.req && res.req.headers['accept-encoding'] || '');
  if (body.length > 1400 && /\bgzip\b/i.test(accept)) {
    zlib.gzip(body, (error, zipped) => {
      if (error || !zipped) {
        res.end(body);
        return;
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(zipped);
    });
    return;
  }
  res.end(body);
}
async function getYouTube() {
  if (!youtubePromise) {
    youtubePromise = (async () => {
      const library = await import('youtubei.js');
      return library.Innertube.create({
        lang: 'pt-PT', location: 'PT', enable_safety_mode: true,
        retrieve_player: false, generate_session_locally: true, enable_session_cache: true
      });
    })().catch(error => { youtubePromise = null; throw error; });
  }
  return youtubePromise;
}
function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.toString === 'function') {
    const result = value.toString();
    if (result && result !== '[object Object]') return result;
  }
  return '';
}
function parseCount(value) {
  const raw = textOf(value).toLowerCase().replace(/\s+/g, ' ').trim();
  const match = raw.match(/([0-9][0-9.,]*)\s*(mil|mi|m|k|b)?/i);
  if (!match) return 0;
  let numberText = match[1];
  if (numberText.includes(',') && numberText.includes('.')) numberText = numberText.replace(/\./g, '').replace(',', '.');
  else numberText = numberText.replace(',', '.');
  const number = Number.parseFloat(numberText);
  if (!Number.isFinite(number)) return 0;
  const suffix = (match[2] || '').toLowerCase();
  const multiplier = suffix === 'mil' || suffix === 'k' ? 1000 :
    suffix === 'mi' || suffix === 'm' ? 1000000 : suffix === 'b' ? 1000000000 : 1;
  return Math.round(number * multiplier);
}
function firstText(...values) {
  for (const value of values) {
    const text = textOf(value);
    if (text) return text;
  }
  return '';
}
function collectStatusLabels(video) {
  const labels = [];
  const add = value => {
    const text = textOf(value);
    if (text) labels.push(text);
  };
  const overlays = [
    ...(Array.from(video.thumbnail_overlays || [])),
    ...(Array.from(video.content_image && video.content_image.overlays || []))
  ];
  for (const overlay of overlays) {
    add(overlay.text);
    for (const badge of Array.from(overlay.badges || [])) add(badge.text || badge.label);
  }
  for (const badge of Array.from(video.badges || [])) add(badge.text || badge.label);
  const rows = video.metadata && video.metadata.metadata && video.metadata.metadata.metadata_rows || [];
  for (const row of Array.from(rows)) {
    add(row.title);
    for (const item of Array.from(row.contents || [])) add(item);
  }
  return labels;
}
function normalizeVideo(video, channelFallback = {}, channelType = 'videos') {
  if (!video) return null;
  const videoId = String(video.video_id || video.id || video.content_id || video.endpoint?.payload?.videoId || '');
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  const author = video.author && typeof video.author === 'object' ? video.author : {};
  const metadata = video.metadata || {};
  const thumbnailView = video.content_image && video.content_image.image;
  const thumbnails = Array.isArray(video.thumbnails) ? video.thumbnails :
    (thumbnailView ? Array.from(thumbnailView) : []);
  const authorThumbnails = Array.isArray(author.thumbnails) ? author.thumbnails :
    (Array.isArray(channelFallback.authorThumbnails) ? channelFallback.authorThumbnails : []);
  const durationValue = video.duration && Number(video.duration.seconds || 0);
  const title = firstText(video.title, metadata.title, video.headline, video.accessibility?.accessibilityData?.label);
  const authorName = firstText(author.name, video.author, video.author_name, channelFallback.name);
  const authorId = String(author.id || video.author_id || video.channel_id || channelFallback.id || '');
  const rawDuration = firstText(video.duration?.text, video.length_text, video.duration,
    ...(Array.isArray(video.content_image?.overlays) ? video.content_image.overlays.flatMap(x => Array.from(x.badges || []).map(b => b.text)) : []));
  const parsedDuration = rawDuration.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  const secondsFromText = parsedDuration ? (Number(parsedDuration[1] || 0) * 3600 + Number(parsedDuration[2]) * 60 + Number(parsedDuration[3])) : 0;
  // Use apenas os indicadores estruturados do YouTube.js.
  // Palavras soltas em metadados e o separador "Em direto" não provam que está ao vivo.
  const isLive = video.is_live === true;
  const isUpcoming = video.is_upcoming === true;
  const isPremiere = video.is_premiere === true;
  return {
    type: 'video', contentType: channelType, title: title || 'Vídeo sem título', videoId,
    author: authorName, authorId,
    authorUrl: String(author.url || (authorId ? '/channel/' + authorId : '')),
    authorThumbnails: authorThumbnails.map(item => ({ url: item.url })).filter(item => item.url),
    videoThumbnails: thumbnails.map(item => ({ quality: Number(item.width || 0) >= 1280 ? 'maxres' : Number(item.width || 0) >= 640 ? 'high' : 'medium', url: item.url })).filter(item => item.url),
    description: firstText(video.description, metadata.description) || '',
    viewCount: parseCount(video.view_count || video.short_view_count || video.views || metadata.view_count),
    publishedText: firstText(video.published, video.published_time, video.publishedText),
    lengthSeconds: Number.isFinite(durationValue) && durationValue > 0 ? durationValue : secondsFromText,
    liveNow: isLive,
    isUpcoming,
    isPremiere,
    // Um vídeo listado no separador Live pode ser uma gravação antiga.
    liveState: isLive ? 'live' : isUpcoming ? 'upcoming' : 'video'
  };
}
function normalizeVideos(nodes, channelFallback = {}, channelType = 'videos') {
  return Array.from(nodes || []).map(video => normalizeVideo(video, channelFallback, channelType)).filter(Boolean);
}
function trimSessions(map, maxEntries = 50) {
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

async function preferNewestChannelVideos(feed, channelId) {
  const isNewest = value => {
    const label = String(value || '').trim().toLowerCase();
    return label.includes('latest') || label.includes('newest') ||
      label.includes('recent') || label.includes('mais recente');
  };

  const primaryFilters = Array.from(feed && feed.filters || []);
  const latestFilter = primaryFilters.find(isNewest);
  if (latestFilter && feed && typeof feed.applyFilter === 'function') {
    try {
      const filtered = await feed.applyFilter(latestFilter);
      console.log('[PlayHub] canal ' + channelId + ': filtro de vídeos mais recentes = ' + latestFilter);
      return filtered;
    } catch (error) {
      console.warn('[PlayHub] não foi possível aplicar o filtro mais recente ao canal ' + channelId + ':', error && error.message ? error.message : error);
    }
  }

  const sortFilters = Array.from(feed && feed.sort_filters || []);
  const latestSort = sortFilters.find(isNewest);
  if (latestSort && feed && typeof feed.applySort === 'function') {
    try {
      const sorted = await feed.applySort(latestSort);
      console.log('[PlayHub] canal ' + channelId + ': ordenação de vídeos mais recentes = ' + latestSort);
      return sorted;
    } catch (error) {
      console.warn('[PlayHub] não foi possível ordenar o canal ' + channelId + ':', error && error.message ? error.message : error);
    }
  }
  console.log('[PlayHub] canal ' + channelId + ': o YouTube não disponibilizou um filtro explícito de data.');
  return feed;
}

function mapChannel(channel) {
  const metadata = channel && channel.metadata ? channel.metadata : {};
  const header = channel && channel.header ? channel.header : {};
  const name = channel && channel.title || metadata.title || textOf(header.title) ||
    (header.author && header.author.name) || 'Canal';
  const avatarList = metadata.avatar || metadata.thumbnail || (header.avatar && header.avatar.thumbnails) || [];
  return {
    author: String(name), name: String(name), subCount: parseCount(metadata.subscriber_count || header.subscriber_count || channel.subscriber_count),
    description: String(metadata.description || ''),
    authorThumbnails: Array.from(avatarList).map(item => ({ url: item.url })).filter(item => item.url),
    verified: false, bannerUrl: '',
    tabs: {
      videos: Boolean(channel && channel.has_videos),
      shorts: true,
      live: Boolean(channel && channel.has_live_streams)
    }
  };
}

async function resolveCurrentLiveVideo(client, channelInfo) {
  const channelId = String(channelInfo && channelInfo.id || '');
  if (!channelId) return null;

  const cached = liveNowSessions.get(channelId);
  if (cached && cached.expiresAt > Date.now()) return cached.video;

  let currentLive = null;
  try {
    // O endpoint /live redireciona diretamente para o vídeo quando o canal está em direto.
    // Quando não há transmissão, o YouTube devolve a página do separador (browseId).
    const endpoint = await client.resolveURL('https://www.youtube.com/channel/' + encodeURIComponent(channelId) + '/live');
    const payload = endpoint && endpoint.payload || {};
    const videoId = String(
      payload.videoId ||
      payload.watchEndpoint?.videoId ||
      payload.reelWatchEndpoint?.videoId ||
      ''
    );

    if (/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      currentLive = normalizeVideo({
        video_id: videoId,
        title: 'Transmissão em direto',
        author: channelInfo.name || channelInfo.author || 'Canal',
        channel_id: channelId,
        is_live: true,
        is_upcoming: false,
        thumbnails: [{
          url: 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg',
          width: 480,
          height: 360
        }]
      }, channelInfo, 'live');
    }
  } catch (error) {
    console.warn('[YouTube.js] não foi possível confirmar /live para ' + channelId + ':', error && error.message ? error.message : error);
  }

  liveNowSessions.set(channelId, {
    video: currentLive,
    expiresAt: Date.now() + 15000
  });
  trimSessions(liveNowSessions, 100);
  return currentLive;
}
function normalizeDataApiVideo(item, channelType = 'videos') {
  const videoId = String(item && item.id && item.id.videoId || '');
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  const snippet = item.snippet || {};
  const channelId = String(snippet.channelId || '');
  const thumbnails = Object.entries(snippet.thumbnails || {}).map(([quality, image]) => ({
    quality,
    url: image && image.url
  })).filter(image => image.url);
  const liveBroadcastContent = String(snippet.liveBroadcastContent || '').toLowerCase();
  const isLive = liveBroadcastContent === 'live';
  const isUpcoming = liveBroadcastContent === 'upcoming';
  return {
    type: 'video',
    contentType: channelType,
    title: String(snippet.title || 'Vídeo sem título'),
    videoId,
    author: String(snippet.channelTitle || 'Canal'),
    authorId: channelId,
    authorUrl: channelId ? '/channel/' + channelId : '',
    authorThumbnails: [],
    videoThumbnails: thumbnails,
    description: String(snippet.description || ''),
    viewCount: 0,
    publishedText: snippet.publishedAt
      ? 'Publicado em ' + new Date(snippet.publishedAt).toLocaleDateString('pt-PT')
      : '',
    lengthSeconds: 0,
    liveNow: isLive,
    isUpcoming,
    isPremiere: false,
    liveState: isLive ? 'live' : isUpcoming ? 'upcoming' : 'video'
  };
}

async function searchWithDataApi(query, page, filter = 'all') {
  const apiKey = String(process.env.YOUTUBE_API_KEY || '').trim();
  if (!apiKey) throw new Error('A pesquisa oficial ainda não está configurada. Adiciona YOUTUBE_API_KEY nas variáveis do serviço playhub-search no Render.');

  const sessionKey = 'data-api:' + filter + ':' + query;
  let state = searchSessions.get(sessionKey);
  if (page === 1 || !state) state = { pages: [], nextPageToken: '' };

  while (state.pages.length < page) {
    const params = new URLSearchParams({
      key: apiKey,
      part: 'snippet',
      q: query,
      type: 'video',
      maxResults: '25',
      regionCode: 'PT',
      relevanceLanguage: 'pt',
      safeSearch: 'strict',
      videoEmbeddable: 'true'
    });
    if (state.nextPageToken) params.set('pageToken', state.nextPageToken);
    if (filter === 'recent') {
      params.set('order', 'date');
      params.set('publishedAfter', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
    } else if (filter === 'live') {
      params.set('eventType', 'live');
    }

    const response = await fetch('https://www.googleapis.com/youtube/v3/search?' + params.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const reason = String(data.error && data.error.errors && data.error.errors[0] && data.error.errors[0].reason || '');
      if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
        throw new Error('A cota diária de pesquisas do YouTube foi atingida. Tenta novamente depois de a cota ser renovada.');
      }
      if (response.status === 403 || response.status === 400) {
        throw new Error('A API do YouTube recusou a chave ou a configuração. Confirma YOUTUBE_API_KEY e a ativação da YouTube Data API v3 no Google Cloud.');
      }
      throw new Error('A API do YouTube respondeu com HTTP ' + response.status + '.');
    }

    state.pages.push((Array.isArray(data.items) ? data.items : [])
      .map(item => normalizeDataApiVideo(item, filter === 'live' ? 'live' : 'videos'))
      .filter(Boolean));
    state.nextPageToken = String(data.nextPageToken || '');
    if (!state.nextPageToken) break;
  }

  searchSessions.set(sessionKey, state);
  trimSessions(searchSessions);
  const videos = state.pages[page - 1] || [];
  const hasNext = page < state.pages.length ||
    (page === state.pages.length && Boolean(state.nextPageToken));
  providerStatus = 'disponível';
  return { videos, hasNext };
}


// Descoberta dinâmica através das listas oficiais do Piped e do Invidious.
// As listas embutidas são apenas fallback quando os documentos oficiais não respondem.
const PIPED_FALLBACK_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.nosebs.ru',
  'https://pipedapi-libre.kavin.rocks',
  'https://piped-api.privacy.com.de',
  'https://pipedapi.adminforge.de',
  'https://api.piped.yt',
  'https://pipedapi.drgns.space',
  'https://pipedapi.owo.si',
  'https://pipedapi.ducks.party',
  'https://piped-api.codespace.cz',
  'https://pipedapi.reallyaweso.me',
  'https://api.piped.private.coffee',
  'https://pipedapi.darkness.services',
  'https://pipedapi.orangenet.cc'
];
const INVIDIOUS_FALLBACK_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com'
];
const PIPED_PUBLIC_INSTANCES = [...PIPED_FALLBACK_INSTANCES];
const INVIDIOUS_PUBLIC_INSTANCES = [...INVIDIOUS_FALLBACK_INSTANCES];

const PIPED_INSTANCES_SOURCE = 'https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md';
const INVIDIOUS_INSTANCES_SOURCE = 'https://raw.githubusercontent.com/iv-org/documentation/master/docs/instances.md';
const INSTANCE_DISCOVERY_TTL_MS = 15 * 60 * 1000;
let instanceDiscoveryAt = 0;
let instanceDiscoveryPromise = null;
let instanceDiscoveryStatus = {
  piped: 'fallback',
  invidious: 'fallback',
  updatedAt: null
};
const instanceCooldowns = new Map();
const instanceLatencies = new Map();

function safePublicOrigin(value, kind) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.port && url.port !== '443') || (url.pathname !== '/' && url.pathname !== '') ||
        url.search || url.hash) return '';
    const host = url.hostname.toLowerCase();
    if (!host.includes('.') || host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return '';
    if (kind === 'piped') {
      if (!/^(?:pipedapi(?:-libre)?|piped-api|api\.piped)\.[a-z0-9.-]+$/.test(host)) return '';
    } else {
      if (!/^[a-z0-9.-]+$/.test(host) || host.endsWith('.onion') || host.endsWith('.i2p') ||
          host.endsWith('.ygg') || host.includes('localhost')) return '';
    }
    return 'https://' + host;
  } catch {
    return '';
  }
}

function uniqueOrigins(values, kind, max = 40) {
  const result = [];
  const seen = new Set();
  for (const value of values) {
    const origin = safePublicOrigin(value, kind);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      result.push(origin);
      if (result.length >= max) break;
    }
  }
  return result;
}

async function fetchDiscoveryText(url) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.5',
      'User-Agent': 'PlayHub/1.2 (+https://youtube-sem-conta.onrender.com)'
    },
    signal: AbortSignal.timeout(7500)
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.text();
}

function parsePipedInstances(markdown) {
  const found = [];
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (!line.includes('|')) continue;
    const columns = line.split('|');
    // A tabela oficial não tem pipe inicial. Também aceitamos o formato com pipe inicial.
    const apiColumn = line.trimStart().startsWith('|') ? 2 : 1;
    const apiCell = String(columns[apiColumn] || '').trim();
    const match = apiCell.match(/https:\/\/[^\s|)]+/i);
    if (match) found.push(match[0].replace(/[.,]+$/, ''));
  }
  return uniqueOrigins(found, 'piped');
}

function parseInvidiousInstances(markdown) {
  const text = String(markdown || '');
  const start = text.indexOf('## List of public Invidious Instances');
  if (start < 0) return [];
  const torStart = text.indexOf('### Tor Onion Services', start);
  const end = torStart >= 0 ? torStart : text.length;
  const section = text.slice(start, end);
  const found = [];
  for (const line of section.split(/\r?\n/)) {
    const match = line.match(/^\s*\*\s*\[[^\]]+\]\((https:\/\/[^)]+)\)/i);
    if (match) found.push(match[1]);
  }
  return uniqueOrigins(found, 'invidious');
}

function replaceList(target, values) {
  target.splice(0, target.length, ...values);
}

async function refreshPublicInstances(force = false) {
  if (!force && Date.now() - instanceDiscoveryAt < INSTANCE_DISCOVERY_TTL_MS) return;
  if (instanceDiscoveryPromise) return instanceDiscoveryPromise;

  instanceDiscoveryPromise = (async () => {
    const [pipedResult, invidiousResult] = await Promise.allSettled([
      fetchDiscoveryText(PIPED_INSTANCES_SOURCE),
      fetchDiscoveryText(INVIDIOUS_INSTANCES_SOURCE)
    ]);

    let piped = pipedResult.status === 'fulfilled' ? parsePipedInstances(pipedResult.value) : [];
    let invidious = invidiousResult.status === 'fulfilled' ? parseInvidiousInstances(invidiousResult.value) : [];
    const pipedDiscovered = piped.length > 0;
    const invidiousDiscovered = invidious.length > 0;

    piped = pipedDiscovered
      ? uniqueOrigins([...piped, ...PIPED_FALLBACK_INSTANCES], 'piped')
      : [...PIPED_FALLBACK_INSTANCES];
    invidious = invidiousDiscovered
      ? uniqueOrigins([...invidious, ...INVIDIOUS_FALLBACK_INSTANCES], 'invidious')
      : [...INVIDIOUS_FALLBACK_INSTANCES];

    replaceList(PIPED_PUBLIC_INSTANCES, piped);
    replaceList(INVIDIOUS_PUBLIC_INSTANCES, invidious);
    instanceDiscoveryAt = Date.now();
    instanceDiscoveryStatus = {
      piped: pipedDiscovered ? 'official list refreshed' : 'using built-in fallback list',
      invidious: invidiousDiscovered ? 'official list refreshed' : 'using built-in fallback list',
      updatedAt: new Date(instanceDiscoveryAt).toISOString()
    };
    console.log('[PlayHub] descoberta de instâncias: Piped=' + PIPED_PUBLIC_INSTANCES.length +
      ', Invidious=' + INVIDIOUS_PUBLIC_INSTANCES.length + '.');
  })().catch(error => {
    console.warn('[PlayHub] descoberta de instâncias falhou; serão usadas as listas de reserva:', error.message);
    replaceList(PIPED_PUBLIC_INSTANCES, [...PIPED_FALLBACK_INSTANCES]);
    replaceList(INVIDIOUS_PUBLIC_INSTANCES, [...INVIDIOUS_FALLBACK_INSTANCES]);
    instanceDiscoveryAt = Date.now();
    instanceDiscoveryStatus = {
      piped: 'using built-in fallback list',
      invidious: 'using built-in fallback list',
      updatedAt: new Date(instanceDiscoveryAt).toISOString()
    };
  }).finally(() => {
    instanceDiscoveryPromise = null;
  });

  return instanceDiscoveryPromise;
}

async function fetchRemoteJson(url) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'PlayHub/1.2 (+https://youtube-sem-conta.onrender.com)'
    },
    signal: AbortSignal.timeout(6500)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error('HTTP ' + response.status);
  if (data == null) throw new Error('A instância não devolveu JSON válido.');
  return data;
}

function recordInstanceFailure(base, error) {
  const message = error && error.message ? error.message : String(error || '');
  const status = Number((message.match(/HTTP (\d{3})/) || [])[1] || 0);
  const cooldown = status === 403 ? 12 * 60 * 1000 :
    status === 429 ? 20 * 60 * 1000 :
    status === 404 ? 60 * 60 * 1000 :
    status >= 500 ? 2 * 60 * 1000 : 3 * 60 * 1000;
  instanceCooldowns.set(base, Date.now() + cooldown);
}

function recordInstanceSuccess(base, elapsedMs) {
  instanceCooldowns.delete(base);
  instanceLatencies.set(base, Math.max(1, elapsedMs));
}

async function firstWorkingInstance(instances, makeUrl, validate) {
  const now = Date.now();
  let candidates = instances.filter(base => (instanceCooldowns.get(base) || 0) <= now);
  if (!candidates.length) candidates = [...instances];
  candidates.sort((a, b) =>
    (instanceLatencies.get(a) || 9000) - (instanceLatencies.get(b) || 9000)
  );

  const errors = [];
  const batchSize = 6;
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    try {
      return await Promise.any(batch.map(async base => {
        const startedAt = Date.now();
        try {
          const data = await fetchRemoteJson(makeUrl(base));
          if (!validate(data)) throw new Error('Formato de resposta inesperado.');
          recordInstanceSuccess(base, Date.now() - startedAt);
          promoteInstance(base);
          return { base, data };
        } catch (error) {
          recordInstanceFailure(base, error);
          errors.push(base + ': ' + (error && error.message ? error.message : String(error)));
          throw error;
        }
      }));
    } catch {
      // Continua para o próximo lote de servidores públicos.
    }
  }

  throw new Error('Nenhuma instância pública respondeu. ' + (errors.slice(0, 6).join('; ') || 'Sem resposta.'));
}

function promoteInstance(base) {
  for (const list of [PIPED_PUBLIC_INSTANCES, INVIDIOUS_PUBLIC_INSTANCES]) {
    const index = list.indexOf(base);
    if (index > 0) {
      list.splice(index, 1);
      list.unshift(base);
    }
  }
}

function normalizePipedVideo(item) {
  const rawUrl = String(item && (item.url || item.videoUrl) || '');
  let videoId = String(item && item.videoId || '');
  if (!videoId && rawUrl) {
    try {
      videoId = new URL(rawUrl, 'https://www.youtube.com').searchParams.get('v') || '';
    } catch {}
  }
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;

  const channelUrl = String(item.uploaderUrl || '');
  const channelMatch = channelUrl.match(/\/channel\/([a-zA-Z0-9_-]{10,64})/);
  const channelId = String(item.uploaderId || (channelMatch && channelMatch[1]) || '');
  const thumbnails = item.thumbnail
    ? [{ quality: 'high', url: String(item.thumbnail) }]
    : [];

  return {
    type: 'video',
    contentType: 'videos',
    title: String(item.title || 'Vídeo sem título'),
    videoId,
    author: String(item.uploaderName || item.uploader || 'Canal'),
    authorId: channelId,
    authorUrl: channelUrl || (channelId ? '/channel/' + channelId : ''),
    authorThumbnails: item.uploaderAvatar ? [{ url: String(item.uploaderAvatar) }] : [],
    videoThumbnails: thumbnails,
    description: String(item.shortDescription || ''),
    viewCount: Number(item.views || 0) || 0,
    publishedText: String(item.uploadedDate || ''),
    lengthSeconds: Number(item.duration || 0) || 0,
    liveNow: Boolean(item.liveNow || item.livestream),
    isUpcoming: false,
    isPremiere: false,
    liveState: item.liveNow || item.livestream ? 'live' : 'video'
  };
}

function normalizeInvidiousVideo(item, channelType = 'videos') {
  const videoId = String(item && item.videoId || '');
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  const isLive = item.liveNow === true;
  const isUpcoming = item.isUpcoming === true;
  return {
    type: 'video',
    contentType: channelType,
    title: String(item.title || 'Vídeo sem título'),
    videoId,
    author: String(item.author || 'Canal'),
    authorId: String(item.authorId || ''),
    authorUrl: String(item.authorUrl || (item.authorId ? '/channel/' + item.authorId : '')),
    authorThumbnails: Array.isArray(item.authorThumbnails)
      ? item.authorThumbnails.map(image => ({ url: image.url })).filter(image => image.url)
      : [],
    videoThumbnails: Array.isArray(item.videoThumbnails)
      ? item.videoThumbnails.map(image => ({ quality: image.quality || 'medium', url: image.url })).filter(image => image.url)
      : [],
    description: String(item.description || ''),
    viewCount: Number(item.viewCount || 0) || 0,
    publishedText: String(item.publishedText || ''),
    lengthSeconds: Number(item.lengthSeconds || 0) || 0,
    liveNow: isLive,
    isUpcoming,
    isPremiere: false,
    liveState: isLive ? 'live' : isUpcoming ? 'upcoming' : 'video'
  };
}

async function startPipedSearch(query, failedInstances = []) {
  const candidates = PIPED_PUBLIC_INSTANCES.filter(base => !failedInstances.includes(base));
  const params = new URLSearchParams({ q: query, filter: 'videos' });
  const result = await firstWorkingInstance(
    candidates,
    base => base + '/search?' + params.toString(),
    data => data && Array.isArray(data.items)
  );
  return {
    base: result.base,
    pages: [result.data.items.map(normalizePipedVideo).filter(Boolean)],
    nextPage: String(result.data.nextpage || ''),
    failedInstances: [...failedInstances]
  };
}

async function searchWithPiped(query, page, filter = 'all') {
  const sessionKey = 'piped:' + filter + ':' + query;
  let state = searchSessions.get(sessionKey);
  if (page === 1 || !state) {
    state = await startPipedSearch(query);
    searchSessions.set(sessionKey, state);
  }

  while (state.pages.length < page && state.nextPage) {
    const params = new URLSearchParams({
      nextpage: state.nextPage,
      q: query,
      filter: 'videos'
    });
    try {
      const data = await fetchRemoteJson(state.base + '/nextpage/search?' + params.toString());
      if (!data || !Array.isArray(data.items)) throw new Error('Formato de continuação inválido.');
      state.pages.push(data.items.map(normalizePipedVideo).filter(Boolean));
      state.nextPage = String(data.nextpage || '');
    } catch (error) {
      const failedInstances = [...state.failedInstances, state.base];
      console.warn('[PlayHub] instância Piped indisponível (' + state.base + '):', error.message);
      state = await startPipedSearch(query, failedInstances);
      searchSessions.set(sessionKey, state);
    }
  }

  searchSessions.set(sessionKey, state);
  trimSessions(searchSessions);
  const videos = state.pages[page - 1] || [];
  const hasNext = page < state.pages.length ||
    (page === state.pages.length && Boolean(state.nextPage));
  activeSearchProvider = 'Piped API';
  providerStatus = 'disponível';
  return { videos, hasNext };
}

async function searchWithInvidious(query, page, filter = 'all') {
  const params = new URLSearchParams({
    q: query,
    type: 'video',
    page: String(page),
    region: 'PT',
    hl: 'pt-PT'
  });
  if (filter === 'recent') params.set('date', 'week');
  if (filter === 'live') params.set('features', 'live');
  if (filter === 'shorts') params.set('features', 'shorts');

  const result = await firstWorkingInstance(
    INVIDIOUS_PUBLIC_INSTANCES,
    base => base + '/api/v1/search?' + params.toString(),
    data => Array.isArray(data)
  );
  const videos = result.data
    .filter(item => item && item.type === 'video')
    .map(item => normalizeInvidiousVideo(item, filter === 'live' ? 'live' : 'videos'))
    .filter(Boolean);

  activeSearchProvider = 'Invidious API';
  providerStatus = 'disponível';
  return { videos, hasNext: videos.length >= 20 };
}


function decodeXmlEntities(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, code) => {
      const number = code[0].toLowerCase() === 'x'
        ? Number.parseInt(code.slice(1), 16)
        : Number.parseInt(code, 10);
      return Number.isFinite(number) && number >= 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : '';
    })
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readXmlField(xml, name) {
  const match = String(xml || '').match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i'));
  return match ? decodeXmlEntities(match[1]) : '';
}

function youtubeVideoFromUrl(rawUrl) {
  try {
    let url = new URL(String(rawUrl || '').trim());
    if (url.hostname === 'www.bing.com' || url.hostname === 'bing.com') {
      const encoded = url.searchParams.get('u') || '';
      if (encoded.startsWith('a1')) {
        const decoded = Buffer.from(encoded.slice(2), 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) url = new URL(decoded);
      }
    }
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    let videoId = '';
    let contentType = 'videos';
    if (host === 'youtu.be') {
      videoId = url.pathname.split('/').filter(Boolean)[0] || '';
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const parts = url.pathname.split('/').filter(Boolean);
      if (url.pathname === '/watch') videoId = url.searchParams.get('v') || '';
      else if (['shorts', 'live', 'embed', 'v'].includes(parts[0]) && parts[1]) {
        videoId = parts[1];
        if (parts[0] === 'shorts') contentType = 'shorts';
      }
    }
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
    return { videoId, contentType };
  } catch {
    return null;
  }
}

function normalizeBingRssVideo(item, filter) {
  const parsed = youtubeVideoFromUrl(item.link);
  if (!parsed) return null;
  if (filter === 'shorts' && parsed.contentType !== 'shorts') return null;
  if (filter !== 'shorts' && parsed.contentType === 'shorts') return null;
  const published = item.published ? new Date(item.published) : null;
  return {
    type: 'video',
    contentType: filter === 'shorts' ? 'shorts' : 'videos',
    title: item.title || 'Vídeo do YouTube',
    videoId: parsed.videoId,
    author: 'YouTube',
    authorId: '',
    authorUrl: '',
    authorThumbnails: [],
    videoThumbnails: [{
      quality: 'high',
      url: 'https://i.ytimg.com/vi/' + parsed.videoId + '/hqdefault.jpg'
    }],
    description: item.description || '',
    viewCount: 0,
    publishedText: published && Number.isFinite(published.getTime())
      ? 'Encontrado em ' + published.toLocaleDateString('pt-PT')
      : '',
    lengthSeconds: 0,
    liveNow: false,
    isUpcoming: false,
    isPremiere: false,
    liveState: 'video'
  };
}

async function searchWithBingRss(query, page, filter = 'all') {
  if (filter === 'live') {
    throw new Error('A pesquisa alternativa não consegue confirmar transmissões ao vivo.');
  }
  const siteFilter = 'site:youtube.com';
  const mediaFilter = filter === 'shorts' ? ' shorts' : '';
  const recentFilter = filter === 'recent'
    ? ' after:' + new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : '';
  const searchQuery = siteFilter + ' ' + query + mediaFilter + recentFilter;
  const params = new URLSearchParams({
    q: searchQuery,
    format: 'rss',
    mkt: 'pt-PT',
    count: '25',
    first: String((Math.max(1, page) - 1) * 25 + 1),
    safeSearch: 'Strict'
  });
  const response = await fetch('https://www.bing.com/search?' + params.toString(), {
    method: 'GET',
    headers: {
      Accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error('Bing RSS respondeu com HTTP ' + response.status + '.');
  const xml = await response.text();
  const items = Array.from(xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi))
    .map(match => ({
      title: readXmlField(match[1], 'title'),
      link: readXmlField(match[1], 'link'),
      description: readXmlField(match[1], 'description'),
      published: readXmlField(match[1], 'pubDate')
    }))
    .filter(item => item.link);
  const videos = items.map(item => normalizeBingRssVideo(item, filter)).filter(Boolean);
  if (!videos.length) {
    throw new Error('Bing RSS não encontrou links diretos de vídeos do YouTube para esta pesquisa.');
  }
  activeSearchProvider = 'Bing RSS (sem chave)';
  providerStatus = 'disponível';
  return { videos, hasNext: videos.length >= 20 };
}

const sourcePins = new Map();

function pinKey(filter, query) {
  return filter + '|' + String(query || '').toLocaleLowerCase('pt-PT');
}

async function searchVideos(query, page, filter = 'all') {
  await refreshPublicInstances();
  if (String(process.env.YOUTUBE_API_KEY || '').trim()) {
    activeSearchProvider = 'YouTube Data API';
    return searchWithDataApi(query, page, filter);
  }

  const publicErrors = [];
  const pinned = sourcePins.get(pinKey(filter, query));
  const tryPiped = () => searchWithPiped(query, page, filter).then(result => ({ ...result, source: 'piped' }));
  const tryInvidious = () => searchWithInvidious(query, page, filter).then(result => ({ ...result, source: 'invidious' }));
  const tryBing = () => searchWithBingRss(query, page, filter).then(result => ({ ...result, source: 'bing' }));

  try {
    let result = null;
    if (pinned === 'bing') result = await tryBing();
    else if (pinned === 'piped') result = await tryPiped();
    else if (pinned === 'invidious' || filter !== 'all') result = await tryInvidious();
    else {
      result = await Promise.any([
        tryPiped().then(value => (value.videos.length ? value : Promise.reject(new Error('Piped sem vídeos')))),
        tryInvidious().then(value => (value.videos.length ? value : Promise.reject(new Error('Invidious sem vídeos'))))
      ]);
    }
    if (result && result.source) {
      sourcePins.set(pinKey(filter, query), result.source);
      if (sourcePins.size > 80) sourcePins.delete(sourcePins.keys().next().value);
      delete result.source;
    }
    if (result) return result;
  } catch (error) {
    const reason = error && error.errors
      ? error.errors.map(item => item && item.message ? item.message : String(item)).join('; ')
      : error && error.message ? error.message : String(error);
    publicErrors.push(reason);
    console.warn('[PlayHub] fontes públicas falharam:', reason);
    if (pinned) sourcePins.delete(pinKey(filter, query));
  }

  // Última alternativa sem chave: pesquisa resultados web indexados e mantém apenas URLs reais do YouTube.
  if (pinned !== 'bing') {
    try {
      const result = await tryBing();
      if (result && result.videos.length) {
        sourcePins.set(pinKey(filter, query), 'bing');
        if (sourcePins.size > 80) sourcePins.delete(sourcePins.keys().next().value);
        delete result.source;
        return result;
      }
    } catch (error) {
      publicErrors.push('Bing RSS: ' + (error && error.message ? error.message : String(error)));
      console.warn('[PlayHub] pesquisa de reserva via Bing RSS falhou:', error && error.message ? error.message : error);
    }
  }

  // Última tentativa no YouTube.js: pode voltar a funcionar se o bloqueio temporário for removido.
  try {
    const client = await getYouTube();
    const sessionKey = 'youtubejs:' + filter + ':' + query;
    let state = searchSessions.get(sessionKey);
    if (page === 1 || !state) {
      const filters = filter === 'recent'
        ? { upload_date: 'week', type: 'video' }
        : filter === 'live'
          ? { type: 'video', features: ['live'] }
          : filter === 'shorts'
            ? { type: 'video', features: ['shorts'] }
            : null;
      const feed = filters ? await client.search(query, filters) : await client.search(query);
      state = {
        feed,
        pages: [normalizeVideos(feed.videos, {}, filter === 'live' ? 'live' : filter === 'shorts' ? 'shorts' : 'videos')]
      };
      searchSessions.set(sessionKey, state);
      trimSessions(searchSessions);
    } else if (page > state.pages.length + 1) {
      return { videos: [], hasNext: false };
    }
    while (state.pages.length < page && state.feed && state.feed.has_continuation) {
      state.feed = await state.feed.getContinuation();
      state.pages.push(normalizeVideos(state.feed.videos, {}, filter === 'live' ? 'live' : 'videos'));
    }
    const videos = state.pages[page - 1] || [];
    const hasNext = page < state.pages.length ||
      (page === state.pages.length && Boolean(state.feed && state.feed.has_continuation));
    activeSearchProvider = 'YouTube.js';
    providerStatus = 'disponível';
    return { videos, hasNext };
  } catch (error) {
    publicErrors.push('YouTube.js: ' + (error && error.message ? error.message : String(error)));
  }

  providerStatus = 'temporariamente indisponível';
  throw new Error('Não foi possível contactar as fontes públicas de pesquisa. ' +
    publicErrors.join(' | ') +
    '. Experimenta novamente mais tarde.');
}
async function fetchNewestChannelPage(channelId, type, page, continuation = '', sort = 'newest') {
  const endpointType = type === 'live' ? 'streams' : type === 'shorts' ? 'shorts' : 'videos';
  const sortBy = ['newest', 'popular', 'oldest'].includes(sort) ? sort : 'newest';
  const params = new URLSearchParams({
    sort_by: sortBy,
    page: String(page),
    region: 'PT',
    hl: 'pt-PT'
  });
  if (continuation) params.set('continuation', continuation);
  const result = await firstWorkingInstance(
    INVIDIOUS_PUBLIC_INSTANCES,
    base => base + '/api/v1/channels/' + encodeURIComponent(channelId) + '/' + endpointType + '?' + params.toString(),
    data => Array.isArray(data) || Boolean(data && Array.isArray(data.videos))
  );
  const items = Array.isArray(result.data) ? result.data : result.data.videos;
  return {
    videos: items
      .filter(item => item && (!item.type || item.type === 'video'))
      .map(item => normalizeInvidiousVideo(item, type))
      .filter(Boolean),
    continuation: String(result.data && !Array.isArray(result.data) ? result.data.continuation || '' : '')
  };
}

async function getChannel(channelId, page, type = 'videos', sort = 'newest') {
  await refreshPublicInstances();
  const tabs = {
    videos: { method: 'getVideos', key: 'videos' },
    shorts: { method: 'getShorts', key: 'shorts' },
    live: { method: 'getLiveStreams', key: 'live' }
  };
  const selectedTab = tabs[type];
  if (!selectedTab) throw new Error('Separador de canal inválido.');
  const client = await getYouTube();
  const sortBy = ['newest', 'popular', 'oldest'].includes(sort) ? sort : 'newest';
  const sessionKey = channelId + ':' + type + ':' + sortBy;
  let state = channelSessions.get(sessionKey);
  if (page === 1 || !state) {
    const baseChannel = await client.getChannel(channelId);
    const channelInfo = mapChannel(baseChannel);
    channelInfo.id = channelId;

    // Consulta o destino /live para mostrar o separador mesmo em canais sem arquivo de lives.
    const currentLive = await resolveCurrentLiveVideo(client, channelInfo);
    if (currentLive) channelInfo.tabs.live = true;

    if (!channelInfo.tabs[selectedTab.key] && type !== 'live' && type !== 'shorts') {
      return { channel: channelInfo, videos: [], hasNext: false };
    }

    let feed = null;
    let videos = [];
    let usePublicChannelPages = false;
    let publicContinuation = '';
    if (channelInfo.tabs[selectedTab.key] || type === 'live' || type === 'shorts') {
      try {
        const newestPage = await fetchNewestChannelPage(channelId, type, 1, '', sortBy);
        videos = newestPage.videos;
        publicContinuation = newestPage.continuation;
        usePublicChannelPages = true;
        console.log('[PlayHub] canal ' + channelId + ': conteúdos mais recentes carregados via Invidious (' + videos.length + ').');
      } catch (error) {
        console.warn('[PlayHub] fonte alternativa do canal indisponível para ' + channelId + ':', error.message);
        if (channelInfo.tabs[selectedTab.key] || type === 'shorts') {
          feed = await baseChannel[selectedTab.method]();
          if (type === 'videos' && sortBy === 'newest') feed = await preferNewestChannelVideos(feed, channelId);
          videos = normalizeVideos(feed.videos, channelInfo, type);
        }
      }
    }

    if (type === 'live' && currentLive) {
      const existingIndex = videos.findIndex(video => video.videoId === currentLive.videoId);
      if (existingIndex >= 0) videos[existingIndex] = currentLive;
      else videos.unshift(currentLive);
    }

    state = {
      channel: channelInfo,
      feed,
      usePublicChannelPages,
      publicContinuation,
      pages: [videos]
    };
    channelSessions.set(sessionKey, state);
    trimSessions(channelSessions);
  } else if (page > state.pages.length + 1) {
    return { channel: state.channel, videos: [], hasNext: false };
  }
  while (state.pages.length < page && state.usePublicChannelPages && state.pages.length < page) {
    const nextPage = await fetchNewestChannelPage(channelId, type, state.pages.length + 1, state.publicContinuation || '', sortBy);
    state.pages.push(nextPage.videos);
    state.publicContinuation = nextPage.continuation;
    if (!nextPage.continuation && nextPage.videos.length < 20) break;
  }
  while (state.pages.length < page && !state.usePublicChannelPages && state.feed && state.feed.has_continuation) {
    state.feed = await state.feed.getContinuation();
    state.pages.push(normalizeVideos(state.feed.videos, state.channel, type));
  }
  const videos = state.pages[page - 1] || [];
  const hasNext = page < state.pages.length ||
    (page === state.pages.length && (state.usePublicChannelPages ? Boolean(state.publicContinuation) || videos.length >= 20 : Boolean(state.feed && state.feed.has_continuation)));
  providerStatus = 'disponível';
  return { channel: state.channel, videos, hasNext };
}
const responseCache = new Map();
const responseInflight = new Map();

function cachedResult(key, ttl, producer) {
  const now = Date.now();
  const hit = responseCache.get(key);
  if (hit && hit.expires > now) return Promise.resolve(hit.value);
  if (responseInflight.has(key)) return responseInflight.get(key);
  const job = Promise.resolve()
    .then(producer)
    .then(value => {
      responseCache.set(key, { expires: Date.now() + ttl, value });
      if (responseCache.size > 180) responseCache.delete(responseCache.keys().next().value);
      return value;
    })
    .finally(() => responseInflight.delete(key));
  responseInflight.set(key, job);
  return job;
}

async function proxyApi(req, res, requestUrl) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método não permitido.' });
  if (requestUrl.pathname === '/api/v1/search') {
    const query = String(requestUrl.searchParams.get('q') || '').trim().slice(0, 180);
    const page = Math.max(1, Math.min(100, Number(requestUrl.searchParams.get('page') || 1)));
    const filter = String(requestUrl.searchParams.get('filter') || 'all').toLowerCase();
    if (!['all', 'recent', 'live', 'shorts'].includes(filter)) return sendJson(res, 400, { error: 'Filtro de pesquisa inválido.' });
    if (!query) return sendJson(res, 400, { error: 'Escreve o que queres pesquisar.' });
    try {
      const ttl = filter === 'live' ? 20000 : 180000;
      const key = 's|' + filter + '|' + page + '|' + query.toLocaleLowerCase('pt-PT');
      const result = await cachedResult(key, ttl, () => searchVideos(query, page, filter));
      const cacheControl = filter === 'live' ? 'private, max-age=15' : 'private, max-age=60';
      return sendJson(res, 200, result, result.hasNext, cacheControl);
    } catch (error) {
      providerStatus = 'temporariamente indisponível';
      const detail = error && error.message ? error.message : String(error);
      console.error('[PlayHub] erro na pesquisa:', detail);
      const message = /status code 403/i.test(detail) && !process.env.YOUTUBE_API_KEY
        ? 'As fontes públicas de pesquisa recusaram temporariamente este servidor. O PlayHub tentou alternativas sem chave, mas nenhuma respondeu. Tenta novamente mais tarde; não é necessário configurar YOUTUBE_API_KEY.'
        : detail;
      return sendJson(res, 502, { error: message });
    }
  }
  const channelPrefix = '/api/v1/channels/';
  if (requestUrl.pathname.startsWith(channelPrefix)) {
    const channelId = requestUrl.pathname.slice(channelPrefix.length);
    if (!/^[a-zA-Z0-9_-]{10,64}$/.test(channelId)) return sendJson(res, 400, { error: 'Identificador de canal inválido.' });
    const page = Math.max(1, Math.min(100, Number(requestUrl.searchParams.get('page') || 1) || 1));
    const type = String(requestUrl.searchParams.get('type') || 'videos').toLowerCase();
    const sort = String(requestUrl.searchParams.get('sort') || 'newest').toLowerCase();
    if (!['videos', 'shorts', 'live'].includes(type)) return sendJson(res, 400, { error: 'Separador de canal inválido.' });
    if (!['newest', 'popular', 'oldest'].includes(sort)) return sendJson(res, 400, { error: 'Ordenação de canal inválida.' });
    try {
      const key = 'c|' + channelId + '|' + type + '|' + sort + '|' + page;
      const result = await cachedResult(key, 120000, () => getChannel(channelId, page, type, sort));
      return sendJson(res, 200, result, result.hasNext, 'private, max-age=60');
    } catch (error) {
      providerStatus = 'temporariamente indisponível';
      console.error('[YouTube.js] erro ao carregar canal:', error && error.message ? error.message : error);
      return sendJson(res, 502, { error: 'Não foi possível carregar este canal. Tenta novamente.' });
    }
  }
  return sendJson(res, 404, { error: 'Endpoint não encontrado.' });
}
const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (requestUrl.pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, service: 'playhub-search', provider: activeSearchProvider, providerStatus, publicInstances: { piped: PIPED_PUBLIC_INSTANCES.length, invidious: INVIDIOUS_PUBLIC_INSTANCES.length }, instanceDiscovery: instanceDiscoveryStatus });
  }
  if (requestUrl.pathname.startsWith('/api/')) {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
      return res.end();
    }
    return proxyApi(req, res, requestUrl);
  }
  if (requestUrl.pathname === '/' || requestUrl.pathname === '/index.html') {
    try {
      const content = await fs.readFile(INDEX_FILE);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return res.end(content);
    } catch { return send(res, 500, 'Não foi possível carregar o site.', 'text/plain; charset=utf-8'); }
  }
  return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
});
server.listen(PORT, HOST, () => {
  console.log('PlayHub a correr na porta ' + PORT + ' com YouTube.js');
  searchVideos('música', 1, 'all').then(result => {
    console.log('[PlayHub] teste inicial de pesquisa via ' + activeSearchProvider + ': ' + result.videos.length + ' vídeos');
  }).catch(error => {
    providerStatus = 'temporariamente indisponível';
    console.error('[PlayHub] teste inicial de pesquisa falhou:', error && error.message ? error.message : error);
  });

});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
