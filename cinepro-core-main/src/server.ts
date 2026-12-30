import dns from 'node:dns';
import net from 'node:net';
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamily(false); } catch {}

import { OMSSServer, OMSSError, BaseProvider } from '@omss/framework';
import 'dotenv/config';

// Guard @omss/framework BaseProvider.cleanThirdPartyProxy so encrypted non-HTTP ?url=<token> params
// (e.g. stream.animeparadise.moe/m3u8?url=RQJO4M...) are never corrupted into invalid proxy targets.
const origCleanThirdPartyProxy = (BaseProvider.prototype as any).cleanThirdPartyProxy;
if (typeof origCleanThirdPartyProxy === 'function') {
    (BaseProvider.prototype as any).cleanThirdPartyProxy = function (proxyUrl: string): string {
        const cleaned = origCleanThirdPartyProxy.call(this, proxyUrl);
        if (typeof cleaned === 'string' && /^https?:\/\/[^/\s]+\.[^/\s]+/i.test(cleaned)) {
            return cleaned;
        }
        return proxyUrl;
    };
}

// Sanitize environment variables since some platforms might inject them with inline comments
for (const key of Object.keys(process.env)) {
    const val = process.env[key];
    if (typeof val === 'string' && val.includes('#')) {
        process.env[key] = val.split('#')[0].trim();
    }
}

// Force valid configurations for the dev server environment
if (!process.env.TMDB_API_KEY || process.env.TMDB_API_KEY === 'your_tmdb_api_key_here' || process.env.TMDB_API_KEY === 'fake_key') {
    process.env.TMDB_API_KEY = '5201b54eb0968700e693a30576d7d4dc';
}

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { knownThirdPartyProxies } from './thirdPartyProxies.js';
import { streamPatterns } from './streamPatterns.js';
import { configure as configureKaizoku } from 'kaizoku-core';
import { setupThreePillarArchitecture, subscribeToStreams } from './threePillars.js';
import {
    durableBaseUrl,
    forceRefreshDurableProxyTarget,
    getDurableEntry,
    resolveDurableProxyTarget,
    resolveDurableSubpath
} from './utils/durableSources.js';
import {
    looksLikeManifestUrl,
    sanitizeUpstreamHeaders as normalizeProxyHeaders,
    resolveManifestUrl,
    rewriteHlsManifest,
    build403HeaderFallbacks,
    decodeFlexibleProxyQuery,
    ProxyHealthTracker
} from './utils/proxyHardening.js';
import { invalidatePlayableCache } from './utils/vidnestV2.js';

const proxyHealth = new ProxyHealthTracker();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const getEnv = (key: string, def?: string): any => {
    const val = process.env[key];
    if (!val) return def;
    return val.split('#')[0].trim() || def;
};

async function main() {
    configureKaizoku({ tmdbApiKey: (getEnv('TMDB_API_KEY') && getEnv('TMDB_API_KEY') !== 'your_tmdb_api_key_here' && getEnv('TMDB_API_KEY') !== 'fake_key') ? getEnv('TMDB_API_KEY') : '5201b54eb0968700e693a30576d7d4dc' });
    
    const server = new OMSSServer({
        name: 'CinePro',
        version: '1.0.0',
        
        // Network
        host: '0.0.0.0',
        port: 3000,
        publicUrl: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL,
        
        // Cache (memory for dev, Redis for prod) — 3 min source TTL prevents serving expired upstream tokens
        cache: {
            type: (getEnv('CACHE_TYPE') as 'memory' | 'redis') ?? 'memory',
            ttl: {
                sources: 60 * 3, // 3 minutes
                subtitles: 60 * 60 * 24
            },
            redis: {
                host: getEnv('REDIS_HOST', 'localhost'),
                port: Number(getEnv('REDIS_PORT', '6379')),
                password: getEnv('REDIS_PASSWORD')
            }
        },
        
        // TMDB
        tmdb: {
            apiKey: (getEnv('TMDB_API_KEY') && getEnv('TMDB_API_KEY') !== 'your_tmdb_api_key_here' && getEnv('TMDB_API_KEY') !== 'fake_key') 
                ? getEnv('TMDB_API_KEY') 
                : '5201b54eb0968700e693a30576d7d4dc',
            cacheTTL: 24 * 60 * 60 // 24h
        },
        
        // Third Party Proxy removal
        proxyConfig: {
            knownThirdPartyProxies: knownThirdPartyProxies,
            streamPatterns
        },
        
        cors: {
            origin: getEnv('CORS_ORIGIN', '*'),
            methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
            allowedHeaders: [
                'Content-Type',
                'Authorization',
                'Range',
                'Accept',
                'Origin',
                'Referer',
                'Cache-Control',
                'Pragma',
                'X-Requested-With'
            ],
            exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'ETag', 'X-Cache', 'X-Stream-Failover'],
            preflightContinue: false,
            optionsSuccessStatus: 204
        }
    });

    // Register providers
    const registry = server.getRegistry();
    const providersDir = path.join(__dirname, './providers/');
    await registry.discoverProviders(providersDir);
    console.log("REGISTERED PROVIDERS:", registry.getProviders().map(p => p.id));
    
    // Mount the Three-Pillar Architecture (Batching, Progressive Delivery & Circuit Breakers)
    setupThreePillarArchitecture(server);
    
    // Smart Sorting: Internet Speed Adaptive
    const app = server.getInstance();
    
    app.addHook('onSend', async (request: any, reply: any, payload: any) => {
        if (typeof payload === 'string' && (request.url.includes('/v1/movies') || request.url.includes('/v1/tv'))) {
            try {
                const data = JSON.parse(payload);
                const proto = request.headers['x-forwarded-proto'] || (request.socket?.encrypted ? 'https' : 'http');
                const host = request.headers['x-forwarded-host'] || request.headers.host || 'localhost:3000';
                const publicBaseUrl = `${proto}://${host}`;
                
                if (data && data.sources && Array.isArray(data.sources)) {
                    // Filter out known dead, blocked, silent, or Indian/Punjabi/Hindi dubbed hosts FIRST
                    data.sources = data.sources.filter((s: any) => {
                        const rawUrl = (s.url || '').toLowerCase();
                        let url = rawUrl;
                        try { url = decodeURIComponent(rawUrl); } catch {}
                        const server = (s.server || '').toLowerCase();
                        const quality = (s.quality || '').toLowerCase();
                        const provName = (s.provider?.name || s.provider?.id || s.provider || '').toLowerCase();

                        // Dead, blocked, 404, or Cloudflare captcha hosts (including BoomChick, Neward WRONG HASH, 4pa.top timeouts)
                        const isHlsTxt = url.includes('master.txt') || url.includes('index.txt') || url.includes('playlist.txt') || url.includes('/hls');
                        if (
                            url.includes('boomchick.org') ||
                            url.includes('boomchick') ||
                            url.includes('neward.cyou') ||
                            url.includes('4pa.top') ||
                            url.includes('professionaladvisory.sbs') ||
                            url.includes('cf.streamflixserver') ||
                            url.includes('goodstream.cc') ||
                            url.includes('staticreverie.site') ||
                            url.includes('animecurx.tech') ||
                            url.includes('halcyoncreative.site') ||
                            url.includes('homechefrecipes.sbs') ||
                            url.includes('individualbranding.cyou') ||
                            url.includes('1pew8ds6mlrojkhtyw9.shop') ||
                            url.includes('onlinecoursecreator.sbs') ||
                            url.includes('aurorionacademy.site') ||
                            url.includes('boltx.stream') ||
                            url.includes('bestx.stream') ||
                            url.includes('appnumber.top') ||
                            url.includes('steman.cyou') ||
                            url.includes('onlinevisibilitysystem.site') ||
                            url.includes('highperformanceread.com') ||
                            url.includes('.ngcloud.app') ||
                            url.includes('hakunaymatata.com') ||
                            url.includes('suprox.xpass.top') ||
                            url.includes('m4mb.1x2.space') ||
                            url.includes('cfbw.p2l.workers.dev') ||
                            url.includes('fetch8.flixcloud.cc') ||
                            url.includes('vercetti.org') ||
                            url.includes('wetki450sit.com') ||
                            url.includes('workerscloud32.workers.dev') ||
                            url.includes('paretocdn.site') ||
                            url.includes('willowgrovelearning.store') ||
                            url.includes('maplebrookdesignstudio.shop') ||
                            url.includes('moon.zenoak.top/s/') ||
                            url.includes('ailok.pe') ||
                            url.includes('fzmovies.net') ||
                            ((url.endsWith('.txt') || url.includes('.txt?')) && !isHlsTxt)
                        ) return false;

                        // Promotional teaser / sample short videos (e.g. 12s/21s promo clips)
                        if (
                            url.includes('aoneroom.com') ||
                            url.includes('animanga.fun') ||
                            url.includes('tiktoks') ||
                            url.includes('streamx.me/videos/netflix.mp4') ||
                            url.includes('/sample/') ||
                            url.includes('sample.mp4') ||
                            url.includes('trailer.mp4') ||
                            url.includes('/promo/') ||
                            url.includes('promo/cinecat')
                        ) return false;

                        // Silent / video-only streams without audio
                        if (url.includes('rousav.tech') || server.includes('apogee')) return false;

                        // Foreign non-English dubbed mirror hosts
                        if (
                            url.includes('cheaptruckrepairs.cc') ||
                            url.includes('480ptvseries.com') ||
                            url.includes('vividdubbing') ||
                            url.includes('hindi') ||
                            url.includes('punjabi') ||
                            url.includes('tamil') ||
                            url.includes('telugu') ||
                            url.includes('latino') ||
                            url.includes('dublado') ||
                            url.includes('castellano') ||
                            server.includes('hindi') ||
                            server.includes('punjabi') ||
                            server.includes('tamil') ||
                            server.includes('telugu') ||
                            server.includes('latino') ||
                            server.includes('dublado') ||
                            server.includes('castellano') ||
                            quality.includes('hindi') ||
                            quality.includes('punjabi') ||
                            quality.includes('tamil') ||
                            quality.includes('telugu') ||
                            quality.includes('latino') ||
                            quality.includes('dublado') ||
                            quality.includes('castellano') ||
                            provName.includes('hindi') ||
                            provName.includes('punjabi') ||
                            provName.includes('tamil') ||
                            provName.includes('telugu')
                        ) return false;

                        return true;
                    });

                    // Universal Provider & Server Namespacing:
                    // Ensures that EVERY provider and mirror has an explicit, unique Server name and Provider ID,
                    // preventing generic names like "Direct 1080p" or undefined servers from colliding and reducing
                    // the visible server count on the frontend from 25+ down to 7-9.
                    for (const src of data.sources) {
                        const rawProvName = (typeof src.provider === 'string' ? src.provider : (src.provider?.name || src.provider?.id || 'Server')).trim();
                        const provBase = rawProvName.replace(/\s*\([^)]*\)$/, '').trim() || 'Server';
                        const rawServer = (src.server || '').trim();
                        const escProv = provBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        const alreadyNamespacedRe = new RegExp(`^${escProv}\\s*\\((.+)\\)$`, 'i');
                        const spacePrefixedRe = new RegExp(`^${escProv}\\s+(.+)$`, 'i');

                        let formattedServer = rawServer;
                        if (!formattedServer || formattedServer.toLowerCase() === 'unknown') {
                            const subTag = rawProvName.includes('(') ? rawProvName.replace(/^.*\(([^)]+)\).*$/, '$1') : 'Stream';
                            formattedServer = `${provBase} (${subTag})`;
                        } else if (alreadyNamespacedRe.test(formattedServer)) {
                            formattedServer = formattedServer.replace(/\s+/g, ' ').trim();
                        } else if (spacePrefixedRe.test(formattedServer)) {
                            const suffix = formattedServer.replace(spacePrefixedRe, '$1').trim();
                            const cleanSuffix = suffix.replace(/^\(([^)]+)\)$/, '$1').replace(/^\(([^)]+)\)\s+/, '$1 ').trim();
                            formattedServer = `${provBase} (${cleanSuffix || 'Stream'})`;
                        } else if (formattedServer.toLowerCase() === provBase.toLowerCase()) {
                            formattedServer = `${provBase} (Stream)`;
                        } else {
                            formattedServer = `${provBase} (${formattedServer})`;
                        }

                        src.server = formattedServer;

                        const serverSlug = formattedServer.toLowerCase().replace(/[^a-z0-9]/g, '');
                        const provId = typeof src.provider === 'object' && src.provider?.id ? src.provider.id : provBase.toLowerCase().replace(/[^a-z0-9]/g, '');
                        src.provider = {
                            name: formattedServer,
                            id: provId.includes(serverSlug) ? provId : `${provId}-${serverSlug}`
                        };
                    }

                    for (const src of data.sources) {
                        // Normalize MKV to MP4 type for browser video element compatibility
                        if (src.type === 'mkv') {
                            src.type = 'mp4';
                        }

                        // Universal Mirage 4K (cine4k.mpddash.workers.dev) & ValhallaStream unwrapper
                        if (src.url && src.url.includes('valhallastream.com')) {
                            try {
                                const parsed = new URL(src.url);
                                const innerUrl = parsed.searchParams.get('url');
                                const rawInnerHeaders = parsed.searchParams.get('headers');
                                if (innerUrl) {
                                    const headers = innerUrl.includes('cine4k.mpddash.workers.dev')
                                        ? { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
                                        : (rawInnerHeaders ? JSON.parse(rawInnerHeaders) : {});
                                    src.url = `${publicBaseUrl}/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: innerUrl, headers }))}`;
                                }
                            } catch {}
                        } else if (src.url && src.url.includes('cine4k.mpddash.workers.dev') && src.url.includes('/v1/proxy')) {
                            try {
                                const parsed = new URL(src.url, publicBaseUrl);
                                const dataParam = parsed.searchParams.get('data');
                                if (dataParam) {
                                    const decoded = JSON.parse(decodeURIComponent(dataParam));
                                    if (decoded?.url?.includes('cine4k.mpddash.workers.dev')) {
                                        decoded.headers = {
                                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                                        };
                                        src.url = `${publicBaseUrl}/v1/proxy?data=${encodeURIComponent(JSON.stringify(decoded))}`;
                                    }
                                }
                            } catch {}
                        }

                        // Ensure disguised MIME Cloudflare worker playlists go through hardened proxy
                        if (src.url && /money-\d+\.workers\.dev/i.test(src.url) && !src.url.includes('/v1/proxy')) {
                            src.url = `${publicBaseUrl}/v1/proxy?data=${encodeURIComponent(JSON.stringify({ url: src.url, headers: {} }))}`;
                        }

                        // Fix proxy baseUrl so remote clients, mobile devices, and CinePro UI connect to the real server
                        if (src.url && src.url.includes('/v1/proxy')) {
                            src.url = src.url.replace(/^https?:\/\/[^/]+(?=\/v1\/proxy)/, publicBaseUrl);
                            if (src.url.startsWith('/v1/proxy')) {
                                src.url = publicBaseUrl + src.url;
                            }
                            // Rewrite proxy URL to have a .mp4 extension so Android DownloadManager doesn't fail
                            src.url = src.url.replace('/v1/proxy?', '/v1/proxy/video.mp4?');
                        }
                    }

                    if (Array.isArray(data.subtitles)) {
                        for (const sub of data.subtitles) {
                            if (sub.url && sub.url.includes('/v1/proxy')) {
                                sub.url = sub.url.replace(/^https?:\/\/[^/]+(?=\/v1\/proxy)/, publicBaseUrl);
                                if (sub.url.startsWith('/v1/proxy')) {
                                    sub.url = publicBaseUrl + sub.url;
                                }
                            }
                        }
                    }

                    // English-First Adaptive Sorting
                    data.sources.sort((a: any, b: any) => {
                        const getScore = (s: any) => {
                            const quality = (s.quality || '').toLowerCase();
                            const type = (s.type || '').toLowerCase();
                            const server = (s.server || '').toLowerCase();
                            const provName = (s.provider?.name || s.provider || '').toLowerCase();
                            let url = (s.url || '').toLowerCase();
                            if (url.includes('/v1/proxy')) {
                                try {
                                    const sid = new URL(s.url).searchParams.get('sid');
                                    if (sid) {
                                        const entry = getDurableEntry(sid);
                                        if (entry?.url) url = entry.url.toLowerCase();
                                    }
                                } catch {}
                            }

                            // Severe penalty for foreign/dubbed audio (except multi-language IPTV Sports, StreamX & Anime Sub/Dub)
                            const isAnimeProvider =
                                provName.includes('animehub') ||
                                provName.includes('2dhive') ||
                                provName.includes('reanime') ||
                                provName.includes('megaplay') ||
                                provName.includes('anikoto') ||
                                provName.includes('aniwave') ||
                                provName.includes('animeparadise') ||
                                provName.includes('animesogo');
                            const isIntentionalMultiLang = provName.includes('streamx') || isAnimeProvider;
                            const hasOnlyNonEnglish = !isIntentionalMultiLang && Array.isArray(s.audioTracks) && s.audioTracks.length > 0 && !s.audioTracks.some((t: any) => (typeof t === 'string' ? t === 'en' : t?.language === 'en'));
                            if (
                                quality.includes('hindi') || quality.includes('punjabi') || quality.includes('tamil') || quality.includes('telugu') || quality.includes('latino') || (!isAnimeProvider && quality.includes('dub')) ||
                                server.includes('hindi') || server.includes('punjabi') || server.includes('tamil') || server.includes('telugu') || server.includes('klikxxi') || server.includes('movies4f') || server.includes('movies5f') || server.includes('latino') || server.includes('dublado') ||
                                url.includes('klikxxi') || url.includes('indoxxi') || url.includes('layarkaca') || url.includes('vividdubbing') ||
                                hasOnlyNonEnglish
                            ) {
                                return -1000;
                            }

                            let score = 50;

                            // Highest priority boost (+120) for verified 100% English & Anime HD sources (4K HDR & 1080p FHD)
                            if (
                                url.includes('cookiebakers') ||
                                url.includes('bluevelvet.space') ||
                                url.includes('zenoak.top') ||
                                url.includes('vidrift.net') ||
                                url.includes('cine4k.mpddash.workers.dev') ||
                                url.includes('nexabloom.top') ||
                                url.includes('echovideo.to') ||
                                url.includes('animeparadise.moe') ||
                                url.includes('remoteconsultinggroup.site') ||
                                url.includes('sprintspeedlight.lol') ||
                                url.includes('finepulfe.xyz') ||
                                url.includes('hscow.com') ||
                                url.includes('fcxmb.com') ||
                                url.includes('goldenkite.top') ||
                                url.includes('cursed.st') ||
                                url.includes('zestcdn.click') ||
                                url.includes('radereaudigid.cyou') ||
                                url.includes('celestialdreamer.lol') ||
                                url.includes('infiniteparadox.live') ||
                                url.includes('trendimovies.com') ||
                                url.includes('streamflixserver.site') ||
                                url.includes('dragonballzfans.xyz') ||
                                url.includes('1x2.space') ||
                                url.includes('bandarked.cyou') ||
                                url.includes('planetaryodyssey.xyz') ||
                                url.includes('cdnvideo11.shop') ||
                                url.includes('framextv.tech') ||
                                url.includes('redipad.shop') ||
                                url.includes('cflul.jne10.workers.dev') ||
                                url.includes('lightspeed.st') ||
                                url.includes('bright67.online')
                            ) {
                                score += 120;
                            }

                            // Verified English-first, Anime & Tier-1 providers receive a solid priority boost (+40)
                            if (
                                isAnimeProvider ||
                                provName.includes('meowtv') ||
                                provName.includes('cinemaarmy') ||
                                provName.includes('watchflix') ||
                                provName.includes('trendimovies') ||
                                provName.includes('streamx') ||
                                provName.includes('vidrift') ||
                                provName.includes('vidsrcwin') ||
                                provName.includes('vidvault') ||
                                provName.includes('vidfast') ||
                                provName.includes('cinecat') ||
                                provName.includes('icefy') ||
                                provName.includes('lmscript') ||
                                provName.includes('vidrock') ||
                                provName.includes('vidzee') ||
                                provName.includes('purstream') ||
                                provName.includes('rivestream') ||
                                provName.includes('superstream') ||
                                provName.includes('vidgod') ||
                                provName.includes('sflix') ||
                                provName.includes('cinesu') ||
                                provName.includes('vixsrc') ||
                                provName.includes('vidup') ||
                                provName.includes('embedsu') ||
                                provName.includes('vidsrc') ||
                                provName.includes('vidlink')
                            ) {
                                score += 40;
                            }

                            if (quality.includes('english')) score += 20;

                            if (quality === 'auto' || type === 'hls' || type === 'dash') {
                                score += 20;
                            } else if (quality.includes('4k') || quality.includes('2160')) {
                                score += 18;
                            } else if (quality.includes('1080')) {
                                score += 15;
                            } else if (quality.includes('720')) {
                                score += 10;
                            } else if (quality.includes('480')) {
                                score += 5;
                            }

                            // Live proxy health penalty: demote hosts currently failing in playback
                            score += proxyHealth.getHostScorePenalty(s.url);

                            return score;
                        };
                        return getScore(b) - getScore(a);
                    });

                    // Filter out exact URLs recently quarantined by live proxy 401/403/404/410 failures
                    // while preserving at least the original list if all entries were quarantined
                    const unquarantined = data.sources.filter((s: any) => !proxyHealth.isUrlQuarantined(s.url));
                    if (unquarantined.length > 0) {
                        data.sources = unquarantined;
                    }
                    
                    return JSON.stringify(data);
                }
            } catch (e) {
                // Ignore parse errors
            }
        }
        return payload;
    });

    // Hardened Media Proxy: SSRF guard, dummy PNG rejection, arbitrary MPEG-TS / fMP4 / MKV wrapper stripping & fake MIME normalization
    const proxyService = (server as any).proxyService;
    let durableProxyHandler: ((request: any, reply: any, sid: string) => Promise<any>) | null = null;
    if (proxyService) {
        const validateProxyTargetUrl = (rawUrl: string) => {
            let parsed: URL;
            try {
                parsed = new URL(rawUrl);
            } catch {
                throw new OMSSError('INVALID_PARAMETER', 'Invalid target URL', 400);
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new OMSSError('INVALID_PARAMETER', 'Unsupported proxy URL protocol', 403);
            }
            const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            if (
                !host ||
                host === 'localhost' ||
                host === '0.0.0.0' ||
                host === '::1' ||
                host.endsWith('.local') ||
                host.endsWith('.internal') ||
                host === 'metadata.google.internal'
            ) {
                throw new OMSSError('INVALID_PARAMETER', 'Disallowed private or internal proxy host', 403);
            }
            const ipVersion = net.isIP(host);
            if (ipVersion === 4) {
                const [a, b] = host.split('.').map(Number);
                if (
                    a === 10 ||
                    a === 127 ||
                    a === 0 ||
                    (a === 169 && b === 254) ||
                    (a === 172 && b >= 16 && b <= 31) ||
                    (a === 192 && b === 168) ||
                    (a === 100 && b >= 64 && b <= 127)
                ) {
                    throw new OMSSError('INVALID_PARAMETER', 'Disallowed private IP target', 403);
                }
            } else if (ipVersion === 6) {
                if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
                    throw new OMSSError('INVALID_PARAMETER', 'Disallowed private IPv6 target', 403);
                }
            }
        };

        const detectAndUnwrapMediaBuffer = (buf: Buffer): { data: Buffer; detectedMime: string | null; isDummyPng: boolean } => {
            if (buf.length === 0) return { data: buf, detectedMime: null, isDummyPng: false };

            // 1. Scan 0..512 for MPEG-TS sync stride (0x47 at i, i+188, i+376) — handles cursed.st@64, tik.1x2.space@70/120
            const maxTsScan = Math.min(buf.length - 377, 512);
            for (let i = 0; i <= maxTsScan; i++) {
                if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
                    return { data: i > 0 ? buf.subarray(i) : buf, detectedMime: 'video/mp2t', isDummyPng: false };
                }
            }
            // Fallback for short final TS segments (< 377B)
            const maxShortTsScan = Math.min(buf.length - 189, 512);
            for (let i = 0; i <= maxShortTsScan; i++) {
                if (buf[i] === 0x47 && buf[i + 188] === 0x47) {
                    return { data: i > 0 ? buf.subarray(i) : buf, detectedMime: 'video/mp2t', isDummyPng: false };
                }
            }
            for (const off of [64, 70, 120]) {
                if (buf.length > off + 1 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[off] === 0x47) {
                    return { data: buf.subarray(off), detectedMime: 'video/mp2t', isDummyPng: false };
                }
            }
            if (buf[0] === 0x47 && buf.length >= 16) {
                return { data: buf, detectedMime: 'video/mp2t', isDummyPng: false };
            }

            // 2. Scan 0..512 for fMP4 box header (ftyp / styp / moof / sidx / moov)
            const maxMp4Scan = Math.min(buf.length - 8, 512);
            for (let i = 0; i <= maxMp4Scan; i++) {
                const tag = buf.toString('ascii', i + 4, i + 8);
                if (tag === 'ftyp' || tag === 'styp' || tag === 'moof' || tag === 'sidx' || tag === 'moov') {
                    const boxSize = buf.readUInt32BE(i);
                    if (boxSize >= 8 && boxSize <= 64 * 1024 * 1024) {
                        return { data: i > 0 ? buf.subarray(i) : buf, detectedMime: 'video/mp4', isDummyPng: false };
                    }
                }
            }

            // 3. Scan 0..64 for Matroska / WebM EBML magic (1a 45 df a3)
            const maxMkvScan = Math.min(buf.length - 4, 64);
            for (let i = 0; i <= maxMkvScan; i++) {
                if (buf[i] === 0x1a && buf[i + 1] === 0x45 && buf[i + 2] === 0xdf && buf[i + 3] === 0xa3) {
                    return { data: i > 0 ? buf.subarray(i) : buf, detectedMime: 'video/x-matroska', isDummyPng: false };
                }
            }

            // 4. Reject small dummy PNG placeholders (e.g., 70-byte 1x1 PNG from dead shards)
            const isDummyPng =
                buf.length <= 512 &&
                buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;

            return { data: buf, detectedMime: null, isDummyPng };
        };

        const isDisguisedNonMediaMime = (mime: string): boolean =>
            /^(image\/|application\/pdf|text\/css|application\/octet-stream)/i.test(mime);

        const sanitizeUpstreamHeaders = (rawHeaders?: Record<string, any>, stripRange: boolean = false): Record<string, string> =>
            normalizeProxyHeaders(rawHeaders, { stripRange });

        const origShouldStream = typeof proxyService.shouldStream === 'function'
            ? proxyService.shouldStream.bind(proxyService)
            : () => false;

        // Never route HLS/DASH manifests into raw streaming mode (manifests must always be rewritten)
        proxyService.shouldStream = function (url: string): boolean {
            if (looksLikeManifestUrl(url)) return false;
            return origShouldStream(url);
        };

        // RFC 3986 safe URL resolution (fixes broken lastIndexOf('/') when base URL has slashes in query params)
        proxyService.resolveUrl = function (baseUrl: string, targetUrl: string): string {
            return resolveManifestUrl(baseUrl, targetUrl);
        };

        // Rewrites all HLS lines (including extensionless chunk IDs) and strips Range from child proxy URLs
        proxyService.rewriteManifest = function (content: string, baseUrl: string, headers?: Record<string, any>): string {
            return rewriteHlsManifest(content, baseUrl, headers, (resolvedUrl, childHeaders) =>
                this.createProxyUrl(resolvedUrl, childHeaders)
            );
        };

        const isTransientFetchError = (err: any): boolean => {
            if (!err) return false;
            const msg = String(err?.message || err).toLowerCase();
            const code = String(err?.cause?.code || err?.code || '').toUpperCase();
            return (
                msg.includes('fetch failed') ||
                msg.includes('terminated') ||
                msg.includes('premature close') ||
                msg.includes('socket') ||
                msg.includes('econnreset') ||
                msg.includes('etimedout') ||
                msg.includes('eai_again') ||
                code === 'ECONNRESET' ||
                code === 'ETIMEDOUT' ||
                code === 'EAI_AGAIN' ||
                code === 'UND_ERR_CONNECT_TIMEOUT' ||
                code === 'UND_ERR_SOCKET' ||
                code === 'UND_ERR_HEADERS_TIMEOUT' ||
                code === 'UND_ERR_BODY_TIMEOUT'
            );
        };

        proxyService.fetchWithTimeout = async function (url: string, init: RequestInit = {}, timeoutMs: number = 20000): Promise<Response> {
            validateProxyTargetUrl(url);
            const cleanHeaders = sanitizeUpstreamHeaders((init as any)?.headers);
            let lastErr: any;
            for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 120 * attempt));
                }
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    const response = await fetch(url, {
                        ...init,
                        headers: cleanHeaders,
                        signal: controller.signal,
                        redirect: 'follow'
                    });
                    validateProxyTargetUrl(response.url || url);
                    return response;
                } catch (err: any) {
                    lastErr = err;
                    if (err instanceof OMSSError) throw err;
                    if (!isTransientFetchError(err) && err?.name !== 'AbortError') {
                        break;
                    }
                } finally {
                    clearTimeout(timer);
                }
            }
            const reason = lastErr?.cause?.code || lastErr?.code || lastErr?.message || 'Upstream connection failed';
            throw new OMSSError('INTERNAL_ERROR', `Upstream proxy connection failed (${reason})`, 502, { url });
        };

        const fetchWithHeaderRecovery = async (
            targetUrl: string,
            reqHeaders: Record<string, string>,
            rangeHeader?: string
        ): Promise<{ response: Response; effectiveHeaders: Record<string, string>; droppedRangeFor416: boolean }> => {
            let effectiveHeaders = { ...reqHeaders };
            let droppedRangeFor416 = false;
            const withRange = (h: Record<string, string>) => (rangeHeader ? { ...h, Range: rangeHeader } : h);

            let response = await proxyService.fetchWithTimeout(targetUrl, {
                method: 'GET',
                headers: withRange(effectiveHeaders)
            });

            // Some HLS CDNs (e.g. zestcdn.click) reject Range probes on segments with 416; retry plain GET
            if (response.status === 416 && rangeHeader) {
                droppedRangeFor416 = true;
                try { await response.body?.cancel(); } catch {}
                const noRange = sanitizeUpstreamHeaders(effectiveHeaders, true);
                response = await proxyService.fetchWithTimeout(targetUrl, {
                    method: 'GET',
                    headers: noRange
                });
            }

            // Brief backoff retry on HTTP 429 rate-limit
            if (response.status === 429) {
                try { await response.body?.cancel(); } catch {}
                await new Promise((r) => setTimeout(r, 350));
                response = await proxyService.fetchWithTimeout(targetUrl, {
                    method: 'GET',
                    headers: droppedRangeFor416 ? sanitizeUpstreamHeaders(effectiveHeaders, true) : withRange(effectiveHeaders)
                });
            }

            // Automatic 401/403 header recovery (cross-origin referer strip & same-origin pairing)
            if (response.status === 401 || response.status === 403) {
                const fallbacks = build403HeaderFallbacks(targetUrl, effectiveHeaders);
                for (const fbHeaders of fallbacks) {
                    try { await response.body?.cancel(); } catch {}
                    const retryRes = await proxyService.fetchWithTimeout(targetUrl, {
                        method: 'GET',
                        headers: droppedRangeFor416 ? sanitizeUpstreamHeaders(fbHeaders, true) : withRange(fbHeaders)
                    });
                    response = retryRes;
                    if (retryRes.ok || retryRes.status === 206) {
                        effectiveHeaders = fbHeaders;
                        break;
                    }
                    if (retryRes.status !== 401 && retryRes.status !== 403) {
                        break;
                    }
                }
            }

            return { response, effectiveHeaders, droppedRangeFor416 };
        };

        const isManifestUrlLine = (line: string): boolean => {
            if (line.startsWith('http://') || line.startsWith('https://') || line.startsWith('//') || line.startsWith('/')) return true;
            return (
                line.includes('.ts') ||
                line.includes('.m3u8') ||
                line.includes('.mp4') ||
                line.includes('.m4s') ||
                line.includes('.webm') ||
                line.includes('.vtt') ||
                line.includes('.key') ||
                line.includes('/') ||
                /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+/.test(line)
            );
        };

        const resolveManifestUrl = (baseUrl: string, targetUrl: string): string => {
            try {
                if (/^https?:\/\//i.test(targetUrl)) return targetUrl;
                return new URL(targetUrl, baseUrl).toString();
            } catch {
                try {
                    return baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1) + targetUrl;
                } catch {
                    return targetUrl;
                }
            }
        };

        const buildDurableManifestUrl = (
            resolvedUrl: string,
            headers: Record<string, string>,
            durable: { sid: string; masterUrl: string }
        ): string => {
            try {
                const masterBase = new URL(durableBaseUrl(durable.masterUrl));
                const resolved = new URL(resolvedUrl);
                if (resolved.origin === masterBase.origin && resolved.pathname.startsWith(masterBase.pathname)) {
                    const rel = resolved.pathname.slice(masterBase.pathname.length) + resolved.search;
                    if (rel && !rel.startsWith('/')) {
                        return `/v1/proxy/video.mp4?sid=${encodeURIComponent(durable.sid)}&p=${encodeURIComponent(rel)}`;
                    }
                }
            } catch {}
            const data = JSON.stringify({ url: resolvedUrl, headers });
            return `/v1/proxy?data=${encodeURIComponent(data)}`;
        };

        const rewriteDurableManifest = (
            content: string,
            baseUrl: string,
            headers: Record<string, string>,
            durable: { sid: string; masterUrl: string }
        ): string => {
            const lines = content.split('\n');
            const rewrittenLines: string[] = [];
            for (const line of lines) {
                const trimmedLine = line.trim();
                if (line.startsWith('#') && /URI\s*=\s*["']([^"']+)["']/i.test(line)) {
                    rewrittenLines.push(
                        line.replace(/URI\s*=\s*["']([^"']+)["']/gi, (match, capturedUrl) => {
                            const resolvedUrl = resolveManifestUrl(baseUrl, capturedUrl);
                            const proxiedUrl = buildDurableManifestUrl(resolvedUrl, headers, durable);
                            const quote = match.includes('"') ? '"' : "'";
                            return `URI=${quote}${proxiedUrl}${quote}`;
                        })
                    );
                    continue;
                }
                if (line.startsWith('#') || trimmedLine === '') {
                    rewrittenLines.push(line);
                    continue;
                }
                if (isManifestUrlLine(trimmedLine)) {
                    const resolvedUrl = resolveManifestUrl(baseUrl, trimmedLine);
                    const proxiedUrl = buildDurableManifestUrl(resolvedUrl, headers, durable);
                    const indent = line.match(/^\s*/)?.[0] ?? '';
                    rewrittenLines.push(indent + proxiedUrl);
                } else {
                    rewrittenLines.push(line);
                }
            }
            return rewrittenLines.join('\n');
        };

        const durableSubpathOverrides = new Map<string, string>();
        const subpathOverrideKey = (sid: string, masterUrl: string, p: string) => `${sid}|${masterUrl}|${p.split('?')[0]}`;

        const resolveSubpathFromFreshMaster = async (
            masterUrl: string,
            p: string,
            headers: Record<string, string>
        ): Promise<string | null> => {
            try {
                const res = await proxyService.fetchWithTimeout(masterUrl, { method: 'GET', headers }, 12000);
                if (!res.ok) {
                    try { await res.body?.cancel(); } catch {}
                    return null;
                }
                const manifest = await res.text();
                if (!manifest || manifest.length > 10 * 1024 * 1024) return null;
                const base = new URL(durableBaseUrl(masterUrl));
                const targetPath = p.split('?')[0].replace(/^\/+/, '');
                const targetFull = p.replace(/^\/+/, '');
                const candidates: Array<{ rel: string; full: string; resolved: string }> = [];
                const addCandidate = (raw: string) => {
                    const resolved = resolveManifestUrl(masterUrl, raw);
                    try {
                        const parsed = new URL(resolved);
                        if (parsed.origin !== base.origin || !parsed.pathname.startsWith(base.pathname)) return;
                        const rel = parsed.pathname.slice(base.pathname.length);
                        candidates.push({ rel, full: rel + parsed.search, resolved });
                    } catch {}
                };
                for (const line of manifest.split('\n')) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    if (trimmed.startsWith('#')) {
                        const uriRe = /URI\s*=\s*["']([^"']+)["']/gi;
                        let m: RegExpExecArray | null;
                        while ((m = uriRe.exec(trimmed)) !== null) {
                            if (m[1]) addCandidate(m[1]);
                        }
                    } else if (isManifestUrlLine(trimmed)) {
                        addCandidate(trimmed);
                    }
                }
                const exact = candidates.find((c) => c.full === targetFull);
                if (exact) return exact.resolved;
                const byPath = candidates.find((c) => c.rel === targetPath);
                return byPath?.resolved || null;
            } catch {
                return null;
            }
        };

        const isRecoverableDurableError = (err: any): boolean => {
            const status = Number(err?.statusCode || err?.status || 0);
            const msg = String(err?.message || err || '').toLowerCase();
            return (
                status === 400 ||
                status === 401 ||
                status === 403 ||
                status === 404 ||
                status === 410 ||
                msg.includes('expired') ||
                msg.includes('invalid token') ||
                msg.includes('invalid link') ||
                msg.includes('wrong hash') ||
                msg.includes('dummy png') ||
                msg.includes('not found')
            );
        };

        proxyService.handleBufferedRequest = async function (proxyData: any) {
            validateProxyTargetUrl(proxyData.url);
            const isLikelyManifest = looksLikeManifestUrl(proxyData.url);
            // Never forward Range to HLS/DASH manifests (avoids truncated playlists / 416 errors)
            const rangeHeader = isLikelyManifest ? undefined : (proxyData.headers?.range ?? proxyData.headers?.Range);
            const baseReqHeaders = sanitizeUpstreamHeaders(proxyData.headers, true);

            let response!: Response;
            let effectiveHeaders = baseReqHeaders;
            let responseData!: Buffer;
            let droppedRangeFor416 = false;
            let lastReadErr: any;

            for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 120 * attempt));
                }
                const fetched = await fetchWithHeaderRecovery(proxyData.url, baseReqHeaders, rangeHeader);
                response = fetched.response;
                effectiveHeaders = fetched.effectiveHeaders;
                droppedRangeFor416 = fetched.droppedRangeFor416;

                if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < 2) {
                    try { await response.body?.cancel(); } catch {}
                    continue;
                }

                if (response.status >= 400) {
                    proxyHealth.recordFailure(proxyData.url, response.status);
                    invalidatePlayableCache(proxyData.url);
                    throw new OMSSError('INTERNAL_ERROR', `Upstream returned ${response.status}`, response.status, { url: proxyData.url });
                }

                try {
                    responseData = Buffer.from(await response.arrayBuffer());
                    lastReadErr = null;
                    break;
                } catch (err: any) {
                    lastReadErr = err;
                    if (!isTransientFetchError(err)) {
                        proxyHealth.recordFailure(proxyData.url, 502);
                        throw new OMSSError('INTERNAL_ERROR', `Upstream body read failed: ${err?.message || 'Error'}`, 502, { url: proxyData.url });
                    }
                }
            }

            if (lastReadErr) {
                proxyHealth.recordFailure(proxyData.url, 502);
                throw new OMSSError('INTERNAL_ERROR', `Upstream body read failed: ${lastReadErr?.message || 'Error'}`, 502, { url: proxyData.url });
            }

            const upstreamType = (response.headers.get('content-type') ?? '').split(';')[0].trim();
            const headText = responseData.subarray(0, 128).toString('utf8');

            const isSubtitleUrl = /\.(vtt|srt|ass|ssa|ttml)(\?.*)?$/i.test(proxyData.url);
            const isPlaylist =
                !isSubtitleUrl &&
                ((upstreamType && /application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml)/i.test(upstreamType)) ||
                    headText.trimStart().startsWith('#EXT') ||
                    headText.includes('<MPD'));

            let outContentType = upstreamType || this.getMimeType(proxyData.url);

            if (isPlaylist) {
                const manifestContent = responseData.toString('utf-8');
                if (
                    manifestContent.includes('WRONG HASH') ||
                    manifestContent.includes('Link expired') ||
                    manifestContent.includes('Invalid link')
                ) {
                    proxyHealth.recordFailure(proxyData.url, 404);
                    invalidatePlayableCache(proxyData.url);
                    throw new OMSSError('INTERNAL_ERROR', 'Upstream link expired or invalid token', 404, { url: proxyData.url });
                }
                // Use post-redirect final URL as base so redirected playlists resolve relative segments accurately
                const effectiveBaseUrl = response.url || proxyData.url;
                const rewrittenContent = proxyData?.durable?.sid && proxyData?.durable?.masterUrl
                    ? rewriteDurableManifest(manifestContent, effectiveBaseUrl, effectiveHeaders, proxyData.durable)
                    : this.rewriteManifest(manifestContent, effectiveBaseUrl, effectiveHeaders);
                responseData = Buffer.from(rewrittenContent, 'utf-8');
                outContentType = manifestContent.includes('<MPD')
                    ? 'application/dash+xml'
                    : 'application/vnd.apple.mpegurl';
            } else {
                const inspected = detectAndUnwrapMediaBuffer(responseData);
                if (inspected.isDummyPng) {
                    proxyHealth.recordFailure(proxyData.url, 404);
                    invalidatePlayableCache(proxyData.url);
                    throw new OMSSError('INTERNAL_ERROR', 'Upstream returned dummy PNG placeholder', 404, { url: proxyData.url });
                }
                responseData = inspected.data;
                if (inspected.detectedMime) {
                    outContentType = inspected.detectedMime;
                } else if (isSubtitleUrl || headText.startsWith('WEBVTT')) {
                    outContentType = proxyData.url.match(/\.vtt/i) || headText.startsWith('WEBVTT') ? 'text/vtt' : 'text/plain';
                } else if (isDisguisedNonMediaMime(outContentType)) {
                    const byExt = this.getMimeType(proxyData.url);
                    outContentType = byExt !== 'application/octet-stream' ? byExt : 'video/mp2t';
                }
            }

            proxyHealth.recordSuccess(proxyData.url);

            let outStatus = response.status;
            const headersOut: Record<string, string> = {
                'Content-Disposition': 'inline',
                'Accept-Ranges': 'bytes',
                // Never cache short-lived token playlists in browser/CDN caches; cache immutable binary segments safely
                'Cache-Control': isPlaylist
                    ? 'no-store, no-cache, must-revalidate'
                    : (response.headers.get('cache-control') ?? 'public, max-age=3600'),
                'Content-Length': String(responseData.length)
            };
            const contentRange = response.headers.get('content-range');
            if (droppedRangeFor416 && rangeHeader && !isPlaylist && responseData.length > 0) {
                const m = String(rangeHeader).match(/bytes=(\d+)-(\d*)/i);
                if (m) {
                    const totalLen = responseData.length;
                    const start = Math.min(Number(m[1]), totalLen - 1);
                    const end = m[2] ? Math.min(Number(m[2]), totalLen - 1) : totalLen - 1;
                    if (start <= end) {
                        responseData = responseData.subarray(start, end + 1);
                        outStatus = 206;
                        headersOut['Content-Range'] = `bytes ${start}-${end}/${totalLen}`;
                        headersOut['Content-Length'] = String(responseData.length);
                    }
                }
            } else if (contentRange && responseData.length > 0 && !isPlaylist) {
                headersOut['Content-Range'] = contentRange;
            }

            return {
                data: responseData,
                contentType: outContentType,
                statusCode: outStatus,
                headers: headersOut
            };
        };

        proxyService.handleStreamingRequest = async function (proxyData: any) {
            validateProxyTargetUrl(proxyData.url);
            const rangeHeader = proxyData.headers?.range ?? proxyData.headers?.Range;
            const baseHeaders = sanitizeUpstreamHeaders(proxyData.headers, true);
            let response!: Response;
            for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 120 * attempt));
                }
                const fetched = await fetchWithHeaderRecovery(proxyData.url, baseHeaders, rangeHeader);
                response = fetched.response;

                if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < 2) {
                    try { await response.body?.cancel(); } catch {}
                    continue;
                }
                break;
            }

            if (response.status >= 400) {
                proxyHealth.recordFailure(proxyData.url, response.status);
                invalidatePlayableCache(proxyData.url);
                throw new OMSSError('INTERNAL_ERROR', `Upstream returned ${response.status}`, response.status, { url: proxyData.url });
            }
            if (!response.body) {
                proxyHealth.recordFailure(proxyData.url, 502);
                throw new OMSSError('INTERNAL_ERROR', 'Upstream returned empty body for streaming request', 502, { url: proxyData.url });
            }

            proxyHealth.recordSuccess(proxyData.url);

            const nodeStream = Readable.fromWeb(response.body as any);
            let contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim() || this.getMimeType(proxyData.url);
            if (isDisguisedNonMediaMime(contentType)) {
                const byExt = this.getMimeType(proxyData.url);
                contentType = byExt !== 'application/octet-stream' ? byExt : 'video/mp4';
            }

            const headersOut: Record<string, string> = {
                'Content-Disposition': 'inline; filename="stream"',
                'Cache-Control': response.headers.get('cache-control') ?? 'public, max-age=3600',
                'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, Content-Range, Last-Modified, ETag'
            };
            const acceptRanges = response.headers.get('accept-ranges') ?? response.headers.get('accept-range');
            if (acceptRanges) headersOut['Accept-Ranges'] = acceptRanges || 'bytes';
            const contentLength = response.headers.get('content-length');
            if (contentLength) headersOut['Content-Length'] = contentLength;
            const contentRange = response.headers.get('content-range');
            if (contentRange) headersOut['Content-Range'] = contentRange;
            const lastModified = response.headers.get('last-modified');
            if (lastModified) headersOut['Last-Modified'] = lastModified;
            const etag = response.headers.get('etag');
            if (etag) headersOut['ETag'] = etag;

            return {
                stream: nodeStream,
                contentType,
                statusCode: response.status,
                headers: headersOut
            };
        };

        durableProxyHandler = async (request: any, reply: any, sid: string) => {
            const p = typeof request.query?.p === 'string' ? request.query.p : '';
            const buildHeaders = (base?: Record<string, any>): Record<string, string> => {
                const headers: Record<string, string> = sanitizeUpstreamHeaders(base);
                delete headers.range;
                delete headers.Range;
                if (request.headers.range) headers.range = String(request.headers.range);
                if (request.headers.Range) headers.Range = String(request.headers.Range);
                return headers;
            };

            const target = await resolveDurableProxyTarget(sid);
            const attempt = async (masterUrl: string, headers: Record<string, string>, explicitUrl?: string) => {
                const override = explicitUrl || (p ? durableSubpathOverrides.get(subpathOverrideKey(sid, masterUrl, p)) : undefined);
                const resolvedUrl = override || (p ? resolveDurableSubpath(masterUrl, p) : masterUrl);
                const proxyData = { url: resolvedUrl, headers, durable: { sid, masterUrl } };
                return await proxyService.proxyRequest(encodeURIComponent(JSON.stringify(proxyData)));
            };

            let response: any = null;
            let lastErr: any = null;
            let masterUrl = target.url;
            let attemptHeaders = buildHeaders(target.headers);
            try {
                response = await attempt(masterUrl, attemptHeaders);
            } catch (err) {
                lastErr = err;
                if (!isRecoverableDurableError(err)) throw err;
            }

            if (!response) {
                try {
                    const refreshed = await forceRefreshDurableProxyTarget(sid, masterUrl);
                    masterUrl = refreshed.url;
                    attemptHeaders = buildHeaders(refreshed.headers);
                } catch {}
                try {
                    response = await attempt(masterUrl, attemptHeaders);
                } catch (err) {
                    lastErr = err;
                    if (!isRecoverableDurableError(err) || !p) throw err;
                }
                if (!response && p) {
                    const mappedUrl = await resolveSubpathFromFreshMaster(masterUrl, p, attemptHeaders);
                    if (mappedUrl) {
                        response = await attempt(masterUrl, attemptHeaders, mappedUrl);
                        if (response && durableSubpathOverrides.size < 10000) {
                            durableSubpathOverrides.set(subpathOverrideKey(sid, masterUrl, p), mappedUrl);
                        }
                    } else if (lastErr) {
                        throw lastErr;
                    }
                }
            }
            if (!response) {
                throw new OMSSError('INTERNAL_ERROR', 'Durable proxy request failed', 502);
            }
            if ('stream' in response) {
                reply.code(response.statusCode).headers(response.headers).type(response.contentType);
                return reply.send(response.stream);
            }
            return reply.code(response.statusCode).headers(response.headers || {}).type(response.contentType).send(response.data);
        };
    }

    // Wrap proxyController.proxy to accept double-encoded ?data= and direct ?url= params cleanly
    const proxyController = (server as any).proxyController;
    if (proxyController && typeof proxyController.proxy === 'function') {
        const origProxyHandler = proxyController.proxy.bind(proxyController);
        proxyController.proxy = async function (request: any, reply: any) {
            const decoded = decodeFlexibleProxyQuery(request.query as any);
            if (decoded) {
                request.query = {
                    ...(request.query || {}),
                    data: encodeURIComponent(JSON.stringify(decoded))
                };
            }
            return origProxyHandler(request, reply);
        };
    }

    const handleProxyVideoRoute = async (request: any, reply: any) => {
        const sid = typeof request.query?.sid === 'string' ? request.query.sid : '';
        if (sid && durableProxyHandler) {
            return await durableProxyHandler(request, reply, sid);
        }
        if (request.method === 'HEAD') {
            const decoded = decodeFlexibleProxyQuery(request.query as any);
            if (!decoded?.url) {
                return reply.code(400).send();
            }
            try {
                const headers = normalizeProxyHeaders(decoded.headers, { stripRange: true });
                const headRes = proxyService?.fetchWithTimeout
                    ? await proxyService.fetchWithTimeout(decoded.url, { method: 'HEAD', headers }, 8000)
                    : null;
                const ct = headRes?.headers.get('content-type') || (looksLikeManifestUrl(decoded.url) ? 'application/vnd.apple.mpegurl' : 'video/mp4');
                const cl = headRes?.headers.get('content-length');
                reply.code(headRes && headRes.status < 400 ? headRes.status : 200);
                reply.header('Content-Type', ct);
                reply.header('Accept-Ranges', 'bytes');
                reply.header('Content-Disposition', 'inline');
                if (cl) reply.header('Content-Length', cl);
                return reply.send();
            } catch (err: any) {
                if (err instanceof OMSSError && (err.statusCode === 400 || err.statusCode === 403)) {
                    return reply.code(err.statusCode).send();
                }
                return reply.code(200).header('Accept-Ranges', 'bytes').send();
            }
        }
        if ((server as any).proxyController?.proxy) {
            return (server as any).proxyController.proxy(request, reply);
        }
        const query = new URLSearchParams(request.query as any).toString();
        return reply.redirect(`/v1/proxy?${query}`);
    };

    app.route({
        method: ['GET', 'HEAD'],
        url: '/v1/proxy/video.mp4',
        handler: handleProxyVideoRoute
    });

    // Real-Time Server-Sent Events (SSE) Progressive Streaming for Movies
    app.get('/v1/movies/:id/stream', async (request: any, reply: any) => {
        const id = request.params.id;
        const cacheKey = `movie:${id}`;

        reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Accel-Buffering': 'no'
        });

        // Push initial heartbeat/connected event
        reply.raw.write(`event: connected\ndata: ${JSON.stringify({ status: 'connected', cacheKey })}\n\n`);

        // Helper to rewrite localhost URLs in SSE payloads to the caller's public origin
        const rewriteSseSourceOrigin = (src: any, baseUrl: string) => {
            if (!src || typeof src !== 'object') return src;
            try {
                const rawJson = JSON.stringify(src);
                if (!rawJson.includes('localhost:3000') && !rawJson.includes('127.0.0.1:3000')) {
                    return src;
                }
                return JSON.parse(
                    rawJson
                        .replace(/https?:\/\/localhost:3000/g, baseUrl)
                        .replace(/https?:\/\/127\.0\.0\.1:3000/g, baseUrl)
                        .replace(/https?%3A%2F%2Flocalhost%3A3000/gi, encodeURIComponent(baseUrl))
                        .replace(/https?%3A%2F%2F127\.0\.0\.1%3A3000/gi, encodeURIComponent(baseUrl))
                );
            } catch {
                return src;
            }
        };

        const reqBaseUrl = getRequestPublicBaseUrl(request);

        // Check cache first: if already resolved, stream immediately
        const cached = await (server as any).sourceService.cache.get(cacheKey);
        if (cached && Array.isArray(cached.sources) && cached.sources.length > 0) {
            for (const s of cached.sources) {
                reply.raw.write(`event: source\ndata: ${JSON.stringify(rewriteSseSourceOrigin(s, reqBaseUrl))}\n\n`);
            }
            reply.raw.write(`event: done\ndata: ${JSON.stringify({ status: 'complete', count: cached.sources.length })}\n\n`);
            reply.raw.end();
            return;
        }

        // Subscribe to real-time provider source events as scrapers complete
        const unsubscribe = subscribeToStreams(cacheKey, (event: any) => {
            if (event.type === 'source') {
                reply.raw.write(`event: source\ndata: ${JSON.stringify(rewriteSseSourceOrigin(event.data, reqBaseUrl))}\n\n`);
            } else if (event.type === 'done') {
                reply.raw.write(`event: done\ndata: ${JSON.stringify(event.data)}\n\n`);
                reply.raw.end();
            }
        });

        request.raw.on('close', () => {
            unsubscribe();
        });

        // Trigger Three-Pillars background scraping
        (server as any).sourceService.getMovieSources(id).catch(() => {});
    });

    // Real-Time Server-Sent Events (SSE) Progressive Streaming for TV Episodes
    app.get('/v1/tv/:id/seasons/:s/episodes/:e/stream', async (request: any, reply: any) => {
        const id = request.params.id;
        const s = Number(request.params.s || 1);
        const e = Number(request.params.e || 1);
        const cacheKey = `tv:${id}:s${s}:e${e}`;
        const reqBaseUrl = getRequestPublicBaseUrl(request);

        reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Accel-Buffering': 'no'
        });

        reply.raw.write(`event: connected\ndata: ${JSON.stringify({ status: 'connected', cacheKey })}\n\n`);

        const rewriteSseSourceOrigin = (src: any, baseUrl: string) => {
            if (!src || typeof src !== 'object') return src;
            try {
                const rawJson = JSON.stringify(src);
                if (!rawJson.includes('localhost:3000') && !rawJson.includes('127.0.0.1:3000')) {
                    return src;
                }
                return JSON.parse(
                    rawJson
                        .replace(/https?:\/\/localhost:3000/g, baseUrl)
                        .replace(/https?:\/\/127\.0\.0\.1:3000/g, baseUrl)
                        .replace(/https?%3A%2F%2Flocalhost%3A3000/gi, encodeURIComponent(baseUrl))
                        .replace(/https?%3A%2F%2F127\.0\.0\.1%3A3000/gi, encodeURIComponent(baseUrl))
                );
            } catch {
                return src;
            }
        };

        const cached = await (server as any).sourceService.cache.get(cacheKey);
        if (cached && Array.isArray(cached.sources) && cached.sources.length > 0) {
            for (const src of cached.sources) {
                reply.raw.write(`event: source\ndata: ${JSON.stringify(rewriteSseSourceOrigin(src, reqBaseUrl))}\n\n`);
            }
            reply.raw.write(`event: done\ndata: ${JSON.stringify({ status: 'complete', count: cached.sources.length })}\n\n`);
            reply.raw.end();
            return;
        }

        const unsubscribe = subscribeToStreams(cacheKey, (event: any) => {
            if (event.type === 'source') {
                reply.raw.write(`event: source\ndata: ${JSON.stringify(rewriteSseSourceOrigin(event.data, reqBaseUrl))}\n\n`);
            } else if (event.type === 'done') {
                reply.raw.write(`event: done\ndata: ${JSON.stringify(event.data)}\n\n`);
                reply.raw.end();
            }
        });

        request.raw.on('close', () => {
            unsubscribe();
        });

        (server as any).sourceService.getTVSources(id, s, e).catch(() => {});
    });

    // Helper to resolve public origin for SSE stream URLs
    function getRequestPublicBaseUrl(request: any): string {
        if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
        if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '');
        const rawProto = String(request.headers['x-forwarded-proto'] || (request.socket?.encrypted ? 'https' : 'http'))
            .split(',')[0]
            .trim();
        const rawHost = String(request.headers['x-forwarded-host'] || request.headers.host || 'localhost:3000')
            .split(',')[0]
            .trim();
        const isLocal = rawHost.startsWith('localhost') || rawHost.startsWith('127.0.0.1');
        const proto = !isLocal ? 'https' : rawProto;
        const resolvedUrl = `${proto}://${rawHost}`;
        if (!isLocal) {
            process.env.DETECTED_PUBLIC_URL = resolvedUrl;
        }
        return resolvedUrl;
    }

    await server.start();
    
    const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000';
    
    // Anti-Sleep Heartbeat for Render's free tier
    // Sends a ping to itself every 14 minutes to prevent the container from sleeping
    if (process.env.RENDER_EXTERNAL_URL) {
        console.log(`[Heartbeat] Anti-sleep activated. Pinging ${process.env.RENDER_EXTERNAL_URL} every 14 minutes.`);
        setInterval(() => {
            fetch(process.env.RENDER_EXTERNAL_URL as string)
                .then(res => console.log(`[Heartbeat] Kept server awake: ${res.status}`))
                .catch(err => console.error(`[Heartbeat] Ping failed:`, err.message));
        }, 14 * 60 * 1000);
    }
    
    const uiUrl = `https://ui.cinepro.cc/?omssurl=${encodeURIComponent(publicUrl)}`;
    const title = '🚀 CinePro/ui is in public testing';
    const contrib = '🤝 We are looking for contributors to improve and develop!';
    const repo = 'Contribute: https://github.com/cinepro-org/ui';
    const tryIt = `💻 Try it out: ${uiUrl} 💻!`;
    const note = 'You will need to give the website "access to local applications" that it works.';
    const lines = [title, '', repo, '', contrib, '', tryIt, '', note];
    
    // compute box width based on longest line
    const width = Math.max(...lines.map((l) => l.length)) + 2;
    const borderTop = '┌' + '─'.repeat(width) + '┐';
    const borderBottom = '└' + '─'.repeat(width) + '┘';
    const pad = (line: string) => '│ ' + line.padEnd(width - 2, ' ') + ' │';
    
    console.log(`\n\n================== CINEPRO BETA ANNOUNCEMENT ==================\n${borderTop}\n${lines.map(pad).join('\n')}\n${borderBottom}\n\n`);
}

export default {
    async fetch(request: any, env: any, ctx: any) {
        return new Response(
            JSON.stringify({
                status: "success",
                message: "CinePro Core is running on Cloudflare Workers",
                note: "Full API functionality requires Node.js environment (Docker/Render/Vercel)."
            }),
            {
                headers: { "Content-Type": "application/json" }
            }
        );
    }
};

const isCloudflareWorker = typeof (globalThis as any).WebSocketPair !== 'undefined';
if (!isCloudflareWorker) {
    main().catch((err) => {
        console.error("Server crashed:", err);
        process.exit(1);
    });
}
