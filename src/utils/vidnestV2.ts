import crypto from 'node:crypto';
import type { ProviderMediaObject, Source, Subtitle } from '@omss/framework';
import { rivestream, purstream, lmscript, configure } from 'kaizoku-core';
import { getSourceType } from './streamType.js';
import { unwrapAndBuildProxyUrl } from '../providers/rivestream/rivestream.js';

// Ensure kaizoku-core always has a valid TMDB API key configured
try {
    const envKey = process.env.TMDB_API_KEY;
    const tmdbApiKey = (envKey && envKey !== 'fake_key' && envKey !== 'your_tmdb_api_key_here')
        ? envKey
        : '5201b54eb0968700e693a30576d7d4dc';
    configure({ tmdbApiKey });
} catch {}

const PLAYABLE_CACHE_TTL_MS = 3 * 60 * 1000;
const playableCache = new Map<string, { ok: boolean; expiresAt: number }>();
const playableInFlight = new Map<string, Promise<boolean>>();

function hasVideoWrapperSignature(buf: Buffer): boolean {
    if (buf.length < 4) return false;
    // MPEG-TS sync stride or byte 0
    if (buf[0] === 0x47) return true;
    const maxScan = Math.min(buf.length - 189, 512);
    for (let i = 0; i <= maxScan; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47) return true;
    }
    // Check common PNG wrapper offsets for short chunks
    for (const off of [64, 70, 120]) {
        if (buf.length > off + 1 && buf[0] === 0x89 && buf[1] === 0x50 && buf[off] === 0x47) return true;
    }
    // fMP4 box (ftyp / styp / moof / sidx / moov)
    const maxMp4Scan = Math.min(buf.length - 8, 512);
    for (let i = 0; i <= maxMp4Scan; i++) {
        const tag = buf.toString('ascii', i + 4, i + 8);
        if (tag === 'ftyp' || tag === 'styp' || tag === 'moof' || tag === 'sidx' || tag === 'moov') {
            const boxSize = buf.readUInt32BE(i);
            if (boxSize >= 8 && boxSize <= 64 * 1024 * 1024) return true;
        }
    }
    // Matroska / WebM EBML header
    for (let i = 0; i <= Math.min(buf.length - 4, 64); i++) {
        if (buf[i] === 0x1a && buf[i + 1] === 0x45 && buf[i + 2] === 0xdf && buf[i + 3] === 0xa3) return true;
    }
    return false;
}

async function readBoundedPrefix(res: Response, maxBytes: number = 65536): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            chunks.push(value);
            total += value.byteLength;
            if (total >= maxBytes) {
                try { await reader.cancel(); } catch {}
                break;
            }
        }
    } catch {
        // Return whatever was read before close
    }
    return Buffer.concat(chunks, Math.min(total, maxBytes));
}

/**
 * Verifies in 1–3 hops that an upstream stream or HLS playlist actually yields playable media bytes.
 * Rejects 403/404/410/428/5xx, HTML/JSON error pages, and <= 512B dummy PNGs.
 */
export async function verifyPlayableStream(
    url: string,
    headers: Record<string, string> = {},
    timeoutMs: number = 3000
): Promise<boolean> {
    if (!url || !isCleanEnglishStream(url)) return false;
    const now = Date.now();
    const cached = playableCache.get(url);
    if (cached && cached.expiresAt > now) return cached.ok;
    if (playableInFlight.has(url)) return playableInFlight.get(url)!;

    const job = (async () => {
        const reqHeaders: Record<string, string> = {
            'User-Agent': DEFAULT_UA,
            ...headers
        };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const looksPlaylist = /\.(m3u8|mpd)(\?|$)|master\.txt|index\.txt|playlist\.txt/i.test(url);
            let res = await fetch(url, {
                headers: looksPlaylist ? reqHeaders : { ...reqHeaders, Range: 'bytes=0-4096' },
                redirect: 'follow',
                signal: controller.signal
            });
            if (res.status === 416 && !looksPlaylist) {
                res = await fetch(url, {
                    headers: reqHeaders,
                    redirect: 'follow',
                    signal: controller.signal
                });
            }
            if (!res.ok) return false;
            const ctype = (res.headers.get('content-type') || '').toLowerCase();
            if (ctype.includes('text/html') || ctype.includes('application/json')) return false;

            const buf = await readBoundedPrefix(res, 65536);
            if (buf.length === 0) return false;

            const headStr = buf.subarray(0, 64).toString('utf8');
            if (headStr.includes('<html') || headStr.includes('<!DOCTYPE') || headStr.includes('WRONG HASH')) {
                return false;
            }

            // Check if HLS playlist -> follow master -> variant -> 1st segment
            if (headStr.trimStart().startsWith('#EXT')) {
                let text = buf.toString('utf8');
                let baseUrl = res.url || url;

                if (text.includes('#EXT-X-STREAM-INF')) {
                    const variantLine = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
                    if (!variantLine) return false;
                    const variantUrl = new URL(variantLine, baseUrl).toString();
                    if (!isCleanEnglishStream(variantUrl)) return false;
                    const vRes = await fetch(variantUrl, {
                        headers: reqHeaders,
                        redirect: 'follow',
                        signal: controller.signal
                    });
                    if (!vRes.ok) return false;
                    text = await vRes.text();
                    baseUrl = vRes.url || variantUrl;
                    if (!text.includes('#EXT')) return false;
                }

                // Follow first segment (or init map) from media playlist; readBoundedPrefix stops cleanly after 4KB without sending Range (avoids 416 on zestcdn etc.)
                let segLine = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
                if (!segLine) {
                    const mapMatch = text.match(/#EXT-X-MAP:[^\n]*URI="([^"]+)"/i);
                    if (mapMatch?.[1]) segLine = mapMatch[1];
                }
                if (!segLine) return false;
                const segUrl = new URL(segLine, baseUrl).toString();
                if (!isCleanEnglishStream(segUrl)) return false;

                const sRes = await fetch(segUrl, {
                    headers: reqHeaders,
                    redirect: 'follow',
                    signal: controller.signal
                });
                if (!sRes.ok) return false;
                const sType = (sRes.headers.get('content-type') || '').toLowerCase();
                if (sType.includes('text/html') || sType.includes('application/json')) return false;
                const sBuf = await readBoundedPrefix(sRes, 4096);
                if (sBuf.length <= 512 && sBuf[0] === 0x89 && sBuf[1] === 0x50 && !hasVideoWrapperSignature(sBuf)) {
                    return false;
                }
                return sBuf.length > 0;
            }

            // Reject 70-byte / small dummy PNGs or fake HTML pages on direct binary endpoints
            if (buf.length <= 512 && buf[0] === 0x89 && buf[1] === 0x50 && !hasVideoWrapperSignature(buf)) {
                return false;
            }
            return true;
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    })();

    playableInFlight.set(url, job);
    try {
        const ok = await job;
        playableCache.set(url, {
            ok,
            expiresAt: Date.now() + (ok ? PLAYABLE_CACHE_TTL_MS : 60 * 1000)
        });
        return ok;
    } finally {
        playableInFlight.delete(url);
    }
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const ENC_DEC_API = 'https://enc-dec.app/api';

const VIDNEST_V2_SECRET = 'K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2';
const VIDNEST_BASE = 'https://promox.vidnest.fun';
const VIDNEST_HEADERS = {
    'User-Agent': DEFAULT_UA,
    'Accept': 'application/json, */*',
    'Origin': 'https://vidnest.fun',
    'Referer': 'https://vidnest.fun/'
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const upstreamCache = new Map<string, { data: any; expiresAt: number }>();
const negativeCache = new Map<string, number>();
const inFlightMap = new Map<string, Promise<any>>();

async function cachedSingleFlight<T>(
    key: string,
    fetcher: () => Promise<T>,
    shouldCache: (val: T) => boolean,
    ttlMs: number = CACHE_TTL_MS
): Promise<T> {
    const now = Date.now();
    const cached = upstreamCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.data as T;
    }
    const negUntil = negativeCache.get(key);
    if (negUntil && negUntil > now) {
        return null as unknown as T;
    }
    if (inFlightMap.has(key)) {
        return inFlightMap.get(key)! as Promise<T>;
    }
    const promise = (async () => {
        try {
            const result = await fetcher();
            if (shouldCache(result)) {
                upstreamCache.set(key, { data: result, expiresAt: Date.now() + ttlMs });
                negativeCache.delete(key);
            }
            return result;
        } finally {
            inFlightMap.delete(key);
        }
    })();
    inFlightMap.set(key, promise);
    return promise;
}

export function getMediaSeasonEpisode(media: ProviderMediaObject): { season: number; episode: number } {
    const season = Number((media as any).season || (media as any).s || 1) || 1;
    const episode = Number((media as any).episode || (media as any).e || 1) || 1;
    (media as any).season = season;
    (media as any).episode = episode;
    (media as any).s = season;
    (media as any).e = episode;
    return { season, episode };
}

export function withVidnestNonce(url: string): string {
    const nonce = crypto.randomBytes(16).toString('base64url');
    return `${url}${url.includes('?') ? '&' : '?'}_n=${encodeURIComponent(nonce)}`;
}

export function decryptVidnestV2(d: string, n: string): any {
    const key = crypto.createHash('sha256').update(`${n}|${VIDNEST_V2_SECRET}`).digest();
    const raw = Buffer.from(d, 'base64url');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(12, raw.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(dec);
}

const VIDNEST_ALPHABET = 'RB0fpH8ZEyVLkv7c2i6MAJ5u3IKFDxlS1NTsnGaqmXYdUrtzjwObCgQP94hoeW+/=';
const LEGACY_MAP: Record<string, number> = {};
for (let i = 0; i < VIDNEST_ALPHABET.length; i++) LEGACY_MAP[VIDNEST_ALPHABET[i]] = i;

function decodeLegacyVidnestBase64(input: string): string {
    let padded = input;
    const mod = padded.length % 4;
    if (mod !== 0) padded += '='.repeat(4 - mod);
    const bytes: number[] = [];
    for (let i = 0; i < padded.length; i += 4) {
        const chunk = padded.slice(i, i + 4);
        const c0 = LEGACY_MAP[chunk[0]] ?? 64;
        const c1 = LEGACY_MAP[chunk[1]] ?? 64;
        const c2 = chunk[2] === '=' ? 64 : (LEGACY_MAP[chunk[2]] ?? 64);
        const c3 = chunk[3] === '=' ? 64 : (LEGACY_MAP[chunk[3]] ?? 64);
        bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
        if (c2 !== 64) bytes.push((((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff);
        if (c3 !== 64) bytes.push((((c2 & 0x03) << 6) | c3) & 0xff);
    }
    return Buffer.from(bytes).toString('utf8');
}

export function isCleanEnglishStream(url: string, server: string = '', quality: string = ''): boolean {
    const u = (url || '').toLowerCase();
    const s = (server || '').toLowerCase();
    const q = (quality || '').toLowerCase();
    if (!u || (!u.startsWith('http://') && !u.startsWith('https://'))) return false;
    const isHlsTxt = u.includes('master.txt') || u.includes('index.txt') || u.includes('playlist.txt') || u.includes('/hls');
    if (
        u.includes('boomchick') ||
        u.includes('cf.streamflixserver') ||
        u.includes('goodstream.cc') ||
        u.includes('cheaptruckrepairs') ||
        u.includes('rousav.tech') ||
        u.includes('onlinevisibilitysystem.site') ||
        u.includes('highperformanceread.com') ||
        u.includes('aoneroom.com') ||
        u.includes('animanga.fun') ||
        u.includes('tiktoks') ||
        u.includes('480ptvseries') ||
        u.includes('neward.cyou') ||
        u.includes('4pa.top') ||
        u.includes('professionaladvisory.sbs') ||
        u.includes('staticreverie.site') ||
        u.includes('halcyoncreative.site') ||
        u.includes('homechefrecipes.sbs') ||
        u.includes('individualbranding.cyou') ||
        u.includes('1pew8ds6mlrojkhtyw9.shop') ||
        u.includes('onlinecoursecreator.sbs') ||
        u.includes('aurorionacademy.site') ||
        u.includes('boltx.stream') ||
        u.includes('bestx.stream') ||
        u.includes('appnumber.top') ||
        u.includes('steman.cyou') ||
        u.includes('.ngcloud.app') ||
        u.includes('hakunaymatata.com') ||
        u.includes('suprox.xpass.top') ||
        u.includes('m4mb.1x2.space') ||
        u.includes('cfbw.p2l.workers.dev') ||
        u.includes('fetch8.flixcloud.cc') ||
        u.includes('vercetti.org') ||
        u.includes('wetki450sit.com') ||
        u.includes('workerscloud32.workers.dev') ||
        u.includes('paretocdn.site') ||
        u.includes('willowgrovelearning.store') ||
        u.includes('maplebrookdesignstudio.shop') ||
        u.includes('hlnom.com') ||
        u.includes('klnwm.com') ||
        ((u.endsWith('.txt') || u.includes('.txt?')) && !isHlsTxt) ||
        s.includes('vanguard') ||
        s.includes('apogee') ||
        q.includes('hindi') || q.includes('tamil') || q.includes('telugu') || q.includes('punjabi') || q.includes('dublado') || q.includes('latino') || q.includes('kannada') || q.includes('bengali') ||
        s.includes('hindi') || s.includes('tamil') || s.includes('telugu') || s.includes('punjabi') || s.includes('dublado') || s.includes('latino') || s.includes('kannada') || s.includes('bengali')
    ) {
        return false;
    }
    return true;
}

export function mergeProviderSources(...sourceLists: Array<Source[] | undefined | null>): Source[] {
    const out: Source[] = [];
    const seen = new Set<string>();
    for (const list of sourceLists) {
        if (!Array.isArray(list)) continue;
        for (const src of list) {
            if (!src?.url) continue;
            const key = `${src.url}::${src.server || ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(src);
        }
    }
    return out;
}

export interface VidnestBackendSpec {
    name: string;
    path: string;
}

// Verified HTTP 200/206 playable promox.vidnest.fun backends
export const DEFAULT_VIDNEST_BACKENDS: VidnestBackendSpec[] = [
    { name: 'Lamda HD', path: 'ophim' },
    { name: 'Prime HD', path: 'rpmvid' },
    { name: 'Direct MKV', path: 'vidzee' }
];

const HEALTHY_FALLBACK_PATHS = ['ophim', 'rpmvid', 'vidzee'] as const;

function normalizeVidnestBackendPath(path: string, providerId: string): string {
    // FlixHQ, MoviesAPI, NextGenCloudFabric, OneHD, VidLink, HollyMovieHD, AllMovies, KlikXXI return 502/404/timeout on promox
    if (
        path === 'nextgencloudfabric' ||
        path === 'onehd' ||
        path === 'vidlink' ||
        path === 'hollymoviehd' ||
        path === 'allmovies' ||
        path === 'flixhq' ||
        path === 'moviesapi' ||
        path === 'yflix' ||
        path === 'rogflix' ||
        path === 'klikxxi'
    ) {
        let hash = 0;
        for (let i = 0; i < providerId.length; i++) {
            hash = ((hash << 5) - hash + providerId.charCodeAt(i)) | 0;
        }
        return HEALTHY_FALLBACK_PATHS[Math.abs(hash) % HEALTHY_FALLBACK_PATHS.length];
    }
    return path;
}

async function fetchVidnestBackendRaw(path: string, segment: string, timeoutMs: number): Promise<any | null> {
    const cacheKey = `vidnestv2:${path}:${segment}`;
    const sharedPromise = cachedSingleFlight(
        cacheKey,
        async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 150));
                }
                try {
                    const reqUrl = withVidnestNonce(`${VIDNEST_BASE}/${path}/${segment}`);
                    const res = await fetch(reqUrl, {
                        headers: VIDNEST_HEADERS,
                        signal: AbortSignal.timeout(3200)
                    });
                    if (!res.ok) {
                        // Fail fast on dead endpoints (403/404/502) to avoid stalling callers
                        if (res.status === 404 || res.status === 403 || res.status === 502) {
                            negativeCache.set(cacheKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
                            return null;
                        }
                        continue;
                    }
                    const json = (await res.json()) as any;
                    if (!json) continue;

                    let data: any = json;
                    if (json.v === 2 && typeof json.d === 'string' && typeof json.n === 'string') {
                        data = decryptVidnestV2(json.d, json.n);
                    } else if (json.encrypted && typeof json.data === 'string') {
                        const raw = decodeLegacyVidnestBase64(json.data);
                        data = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    } else if (json.data) {
                        data = typeof json.data === 'string' ? JSON.parse(json.data) : json.data;
                    }
                    if (data && typeof data === 'object' && (data.url || (Array.isArray(data.streams) && data.streams.length > 0) || (Array.isArray(data.sources) && data.sources.length > 0))) {
                        return data;
                    }
                } catch {}
            }
            return null;
        },
        (val) => Boolean(val && (val.url || (Array.isArray(val.streams) && val.streams.length > 0) || (Array.isArray(val.sources) && val.sources.length > 0)))
    );

    const callerTimeout = Math.min(Math.max(timeoutMs, 1800), 3800);
    return Promise.race([
        sharedPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), callerTimeout))
    ]);
}

/**
 * Resolves streams from new.vidnest.fun using v2 nonce signing & AES-256-GCM decryption.
 */
export async function resolveVidnestV2(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    backends: VidnestBackendSpec[] = DEFAULT_VIDNEST_BACKENDS,
    timeoutMs: number = 2800
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segment = media.type === 'tv'
        ? `tv/${media.tmdbId}/${season}/${episode}`
        : `movie/${media.tmdbId}`;

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    const seenUrls = new Set<string>();

    const normalizedBackends: VidnestBackendSpec[] = [];
    const seenPaths = new Set<string>();
    for (const b of backends) {
        const mappedPath = normalizeVidnestBackendPath(b.path, providerId);
        if (seenPaths.has(mappedPath)) continue;
        seenPaths.add(mappedPath);
        normalizedBackends.push({ name: b.name, path: mappedPath });
    }
    // Ensure ophim (reliable on both Movies & TV) is always queried alongside any movie-only path
    if (!seenPaths.has('ophim')) {
        seenPaths.add('ophim');
        normalizedBackends.push({ name: 'Lamda HD', path: 'ophim' });
    }

    await Promise.allSettled(normalizedBackends.map(async (b) => {
        try {
            const data = await fetchVidnestBackendRaw(b.path, segment, timeoutMs);
            if (!data || typeof data !== 'object') return;

            if (Array.isArray(data.subtitles)) {
                for (const sub of data.subtitles) {
                    if (sub?.url && typeof sub.url === 'string' && sub.url.startsWith('http')) {
                        subtitles.push({
                            url: sub.url,
                            language: (sub.lang || sub.language || 'en').slice(0, 2).toLowerCase(),
                            label: sub.lang || sub.label || 'English',
                            format: sub.url.endsWith('.srt') ? 'srt' : 'vtt'
                        } as Subtitle);
                    }
                }
            }

            if (typeof data.url === 'string' && isCleanEnglishStream(data.url, b.name, data.quality)) {
                if (!seenUrls.has(data.url)) {
                    seenUrls.add(data.url);
                    const ok = await verifyPlayableStream(data.url, data.headers || {}, 2400);
                    if (ok) {
                        const forceMimeProxy = /money-\d+\.workers\.dev|hscow\.com|fcxmb\.com|cursed\.st|ferb\.st|lightspeed\.st|bright67\.online|1x2\.space/i.test(data.url);
                        const finalUrl = (!data.url.toLowerCase().includes('streamflixserver.site') && (forceMimeProxy || (data.headers && Object.keys(data.headers).length > 0)))
                            ? createProxyFn(data.url, data.headers || {})
                            : data.url;
                        sources.push({
                            url: finalUrl,
                            quality: data.quality && data.quality !== 'auto' ? data.quality : '1080p',
                            type: getSourceType(data.url, data.type === 'hls' || data.url.includes('.m3u8') || data.url.includes('/hls/')),
                            server: b.name,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${providerName} (${b.name})`,
                                id: `${providerId}-${b.path}`
                            }
                        });
                    }
                }

                if (data.url.includes('/hls/')) {
                    try {
                        const b64Part = data.url.split('/hls/')[1]?.split('/')[0];
                        if (b64Part) {
                            const decodedInner = JSON.parse(Buffer.from(b64Part, 'base64url').toString('utf8'));
                            const innerHeaders = decodedInner?.h || { Referer: 'https://www.movy.sx/' };
                            if (Array.isArray(decodedInner?.v)) {
                                await Promise.allSettled(decodedInner.v.map(async (v: any) => {
                                    if (v?.u && isCleanEnglishStream(v.u, b.name, v.q) && !seenUrls.has(v.u)) {
                                        seenUrls.add(v.u);
                                        if (!(await verifyPlayableStream(v.u, innerHeaders, 2400))) return;
                                        const qLabel = v.q === '2160p' ? '4K' : (v.q || '1080p');
                                        const sLabel = `${b.name} ${qLabel}`;
                                        const proxied = createProxyFn(v.u, innerHeaders);
                                        sources.push({
                                            url: proxied,
                                            quality: qLabel,
                                            type: 'hls',
                                            server: sLabel,
                                            audioTracks: [{ language: 'en', label: 'English' }],
                                            provider: {
                                                name: `${providerName} (${sLabel})`,
                                                id: `${providerId}-${b.path}-${qLabel.toLowerCase()}`
                                            }
                                        });
                                    }
                                }));
                            }
                        }
                    } catch {}
                }
            }

            const streamArr = Array.isArray(data.streams)
                ? data.streams
                : (Array.isArray(data.sources) ? data.sources : []);

            await Promise.allSettled(streamArr.map(async (s: any, rawIdx: number) => {
                const rawUrl = s?.url || s?.file || s?.link;
                const q = s?.quality || s?.language || '1080p';
                if (!rawUrl || !isCleanEnglishStream(rawUrl, b.name, q)) return;
                if (seenUrls.has(rawUrl)) return;
                seenUrls.add(rawUrl);

                const sHeaders = s.headers || data.headers || {};
                if (!(await verifyPlayableStream(rawUrl, sHeaders, 2400))) return;
                const forceMimeProxy = /money-\d+\.workers\.dev|hscow\.com|fcxmb\.com|cursed\.st|ferb\.st|lightspeed\.st|bright67\.online|1x2\.space/i.test(rawUrl);
                const finalUrl = (!rawUrl.toLowerCase().includes('streamflixserver.site') && (forceMimeProxy || Object.keys(sHeaders).length > 0))
                    ? createProxyFn(rawUrl, sHeaders)
                    : rawUrl;
                const sLabel = rawIdx === 0 ? b.name : `${b.name} ${rawIdx + 1}`;
                sources.push({
                    url: finalUrl,
                    quality: q === 'auto' ? '1080p' : q,
                    type: getSourceType(rawUrl, s.type === 'hls' || rawUrl.includes('.m3u8')),
                    server: sLabel,
                    audioTracks: [{ language: 'en', label: 'English' }],
                    provider: {
                        name: `${providerName} (${sLabel})`,
                        id: `${providerId}-${b.path}-${rawIdx + 1}`
                    }
                });
            }));
        } catch {}
    }));

    return { sources, subtitles };
}

/**
 * Resolves native fast VidLink streams (vidlink.pro/api/b/ via enc-vidlink, ~150ms).
 */
export async function resolveVidlinkNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const VL_HEADERS = {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://vidlink.pro/',
        'Origin': 'https://vidlink.pro'
    };

    const sharedPromise = cachedSingleFlight(
        `vidlink:${segmentKey}`,
        async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    await new Promise((r) => setTimeout(r, 150));
                }
                try {
                    const encRes = await fetch(`${ENC_DEC_API}/enc-vidlink?text=${encodeURIComponent(String(media.tmdbId))}`, {
                        headers: VL_HEADERS,
                        signal: AbortSignal.timeout(3000)
                    });
                    if (!encRes.ok) continue;
                    const encData = (await encRes.json()) as any;
                    const encId = encData?.result;
                    if (!encId) continue;

                    const endpoint = media.type === 'tv'
                        ? `https://vidlink.pro/api/b/tv/${encId}/${season}/${episode}`
                        : `https://vidlink.pro/api/b/movie/${encId}`;

                    const streamRes = await fetch(endpoint, {
                        headers: VL_HEADERS,
                        signal: AbortSignal.timeout(3500)
                    });
                    if (!streamRes.ok) continue;
                    const data = (await streamRes.json()) as any;
                    if (data?.stream && (data.stream.qualities || data.stream.playlist)) {
                        return data.stream;
                    }
                } catch {}
            }
            return null;
        },
        (val) => Boolean(val && (val.qualities || val.playlist))
    );

    const stream = await Promise.race([
        sharedPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 2400), 4500)))
    ]);

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    if (!stream) return { sources, subtitles };

    const candidateChecks: Array<Promise<Source | null>> = [];

    if (stream.qualities && typeof stream.qualities === 'object') {
        const entries = Object.entries(stream.qualities) as [string, any][];
        entries.sort((a, b) => (parseInt(b[0], 10) || 0) - (parseInt(a[0], 10) || 0));
        for (const [q, details] of entries) {
            if (details?.url && isCleanEnglishStream(details.url, 'Direct', q)) {
                candidateChecks.push((async () => {
                    const ok = await verifyPlayableStream(details.url, VL_HEADERS, 2200);
                    if (!ok) return null;
                    const qLabel = q.includes('p') ? q : `${q}p`;
                    return {
                        url: details.url,
                        quality: qLabel,
                        type: getSourceType(details.url, details.type === 'hls' || details.url.includes('.m3u8')),
                        server: `Direct ${qLabel}`,
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${providerName} (Direct ${qLabel})`,
                            id: `${providerId}-direct-${qLabel.toLowerCase()}`
                        }
                    } as Source;
                })());
            }
        }
    }

    if (typeof stream.playlist === 'string' && isCleanEnglishStream(stream.playlist, 'HLS Master')) {
        const plUrl = stream.playlist;
        candidateChecks.push((async () => {
            const ok = await verifyPlayableStream(plUrl, VL_HEADERS, 2200);
            if (!ok) return null;
            return {
                url: createProxyFn(plUrl, VL_HEADERS),
                quality: '1080p',
                type: 'hls',
                server: 'HLS Master',
                audioTracks: [{ language: 'en', label: 'English' }],
                provider: {
                    name: `${providerName} (HLS Master)`,
                    id: `${providerId}-hls`
                }
            } as Source;
        })());
    }

    const settledSources = await Promise.all(candidateChecks);
    for (const s of settledSources) {
        if (s) sources.push(s);
    }

    if (Array.isArray(stream.captions)) {
        for (const sub of stream.captions) {
            if (sub?.url && typeof sub.url === 'string' && sub.url.startsWith('http')) {
                subtitles.push({
                    url: sub.url,
                    language: (sub.language || 'en').slice(0, 2).toLowerCase(),
                    label: sub.language || 'English',
                    format: sub.type === 'srt' || sub.url.endsWith('.srt') ? 'srt' : 'vtt'
                } as Subtitle);
            }
        }
    }

    return { sources, subtitles };
}

/**
 * Resolves native CineJoy / Wing.st 4K/1080p HLS streams (Light, Nebula, Sirius, Polaris).
 */
let cachedCinejoyServers: { list: Array<{ name: string; is4k: boolean }>; expiresAt: number } | null = null;

async function getCinejoyServerList(): Promise<Array<{ name: string; is4k: boolean }>> {
    const now = Date.now();
    if (cachedCinejoyServers && cachedCinejoyServers.expiresAt > now) {
        return cachedCinejoyServers.list;
    }
    const fallback = [
        { name: 'Light', is4k: true },
        { name: 'Sirius', is4k: true },
        { name: 'Nebula', is4k: false },
        { name: 'Polaris', is4k: false }
    ];
    try {
        const res = await fetch('https://api.wing.st/servers', {
            headers: {
                'Accept': '*/*',
                'Origin': 'https://cinejoy.pk',
                'Referer': 'https://cinejoy.pk/',
                'User-Agent': DEFAULT_UA
            },
            signal: AbortSignal.timeout(2500)
        });
        if (res.ok) {
            const json = (await res.json()) as any;
            if (Array.isArray(json?.servers) && json.servers.length > 0) {
                const list = json.servers
                    .filter((s: any) => s?.name && s.status !== 'down')
                    .map((s: any) => ({ name: String(s.name), is4k: Boolean(s['4k']) }));
                if (list.length > 0) {
                    cachedCinejoyServers = { list, expiresAt: now + 15 * 60 * 1000 };
                    return list;
                }
            }
        }
    } catch {}
    cachedCinejoyServers = { list: fallback, expiresAt: now + 5 * 60 * 1000 };
    return fallback;
}

export async function resolveCinejoyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const CJ_HEADERS = {
        'Accept': '*/*',
        'Origin': 'https://cinejoy.pk',
        'Referer': 'https://cinejoy.pk/',
        'User-Agent': DEFAULT_UA
    };

    const rawItemsPromise = (async () => {
        const cacheKey = `cinejoy:${segmentKey}`;
        const now = Date.now();
        const cached = upstreamCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached.data as Array<{ serverName: string; url: string; quality: string; captions: any[] }>;
        }

        const partialList: Array<{ serverName: string; url: string; quality: string; captions: any[] }> = [];
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const list: Array<{ serverName: string; url: string; quality: string; captions: any[] }> = [];
                try {
                    const title = String(media.title || media.tmdbId || 'Movie');
                    const year = String((media as any).year || (media as any).releaseYear || '2024');
                    const imdb = String((media as any).imdbId || '');
                    const rawServers = await getCinejoyServerList();
                    const order = ['Polaris', 'Light', 'Nebula', 'Sirius'];
                    const servers = [...rawServers].sort((a, b) => {
                        const ia = order.indexOf(a.name);
                        const ib = order.indexOf(b.name);
                        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
                    });

                    await Promise.allSettled(servers.map(async (srv) => {
                        try {
                            const targetUrl = media.type === 'tv'
                                ? `https://api.wing.st/?title=${encodeURIComponent(title)}&type=series&year=${encodeURIComponent(year)}&imdb=${encodeURIComponent(imdb)}&tmdb=${encodeURIComponent(String(media.tmdbId))}&server=${encodeURIComponent(srv.name)}&season=${season}&episode=${episode}`
                                : `https://api.wing.st/?title=${encodeURIComponent(title)}&type=movie&year=${encodeURIComponent(year)}&imdb=${encodeURIComponent(imdb)}&tmdb=${encodeURIComponent(String(media.tmdbId))}&server=${encodeURIComponent(srv.name)}`;

                            const encRes = await fetch(`${ENC_DEC_API}/enc-cinejoy?url=${encodeURIComponent(targetUrl)}`, {
                                signal: AbortSignal.timeout(2800)
                            });
                            if (!encRes.ok) return;
                            const encJson = (await encRes.json()) as any;
                            if (encJson?.status !== 200 || !encJson?.result?.data || !encJson?.result?.state) return;

                            const payload = Buffer.from(encJson.result.data, 'base64url');
                            const gRes = await fetch('https://api.wing.st/g', {
                                method: 'POST',
                                body: payload,
                                headers: CJ_HEADERS,
                                signal: AbortSignal.timeout(4000)
                            });
                            if (!gRes.ok) return;
                            const gBuf = Buffer.from(await gRes.arrayBuffer());
                            if (gBuf.length === 0) return;

                            const decRes = await fetch(`${ENC_DEC_API}/dec-cinejoy`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    text: gBuf.toString('base64url'),
                                    state: encJson.result.state
                                }),
                                signal: AbortSignal.timeout(2800)
                            });
                            if (!decRes.ok) return;
                            const decJson = (await decRes.json()) as any;
                            const streamArr = decJson?.result?.data?.stream;
                            if (!Array.isArray(streamArr) || streamArr.length === 0) return;

                            const primary = streamArr[0];
                            const playlist = primary?.playlist || primary?.url;
                            if (!playlist || typeof playlist !== 'string' || !isCleanEnglishStream(playlist, srv.name)) {
                                return;
                            }
                            const resolvedItem = {
                                serverName: srv.name,
                                url: playlist,
                                quality: srv.is4k ? '4K' : '1080p',
                                captions: Array.isArray(primary.captions) ? primary.captions : []
                            };
                            list.push(resolvedItem);
                            partialList.push(resolvedItem);
                        } catch {}
                    }));
                } catch {}
                return list;
            },
            (val) => Array.isArray(val) && val.length > 0
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 2600), 4400)))
        ]);
        if (Array.isArray(settled) && settled.length > 0) {
            return settled;
        }
        return partialList;
    })();

    const rawItems = await rawItemsPromise;

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    const seenSub = new Set<string>();

    for (const item of rawItems) {
        for (const c of item.captions) {
            if (c?.url && typeof c.url === 'string' && c.url.startsWith('http') && !seenSub.has(c.url)) {
                seenSub.add(c.url);
                subtitles.push({
                    url: c.url,
                    language: (c.language || c.id || 'en').slice(0, 2).toLowerCase(),
                    label: c.label || c.language || 'English',
                    format: c.type === 'srt' || c.url.endsWith('.srt') ? 'srt' : 'vtt'
                } as Subtitle);
            }
        }

        const proxiedUrl = createProxyFn(item.url, {
            'User-Agent': DEFAULT_UA,
            'Referer': 'https://cinejoy.pk/',
            'Origin': 'https://cinejoy.pk'
        });

        sources.push({
            url: proxiedUrl,
            quality: item.quality,
            type: getSourceType(item.url, true),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles };
}

/**
 * Resolves native Hexa.su / Flixer.su HLS streams (Alpha, Bravo, Delta, Echo) using cached Cap PoW token.
 */
let hexaCapState: { token: string; remainingUses: number; expiresAt: number } | null = null;
let hexaCapInFlight: Promise<string | null> | null = null;

async function getHexaCapToken(): Promise<string | null> {
    const now = Date.now();
    if (hexaCapState && hexaCapState.remainingUses > 0 && hexaCapState.expiresAt > now) {
        hexaCapState.remainingUses--;
        return hexaCapState.token;
    }
    if (hexaCapInFlight) {
        return hexaCapInFlight;
    }
    hexaCapInFlight = (async () => {
        try {
            const chHeaders = {
                'accept-language': 'en-US,en;q=0.9',
                'origin': 'https://hexa.su',
                'referer': 'https://hexa.su/',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 OPR/129.0.0.0 (Edition std-2)'
            };
            const challengeRes = await fetch('https://cap.hexa.su/15d2cf0395/challenge', {
                method: 'POST',
                headers: chHeaders,
                signal: AbortSignal.timeout(3000)
            });
            if (!challengeRes.ok) return null;
            const challenge = await challengeRes.json();

            const encRes = await fetch(`${ENC_DEC_API}/enc-hexa`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ challenge_data: challenge }),
                signal: AbortSignal.timeout(3000)
            });
            if (!encRes.ok) return null;
            const encJson = (await encRes.json()) as any;
            if (encJson?.status !== 200 || !encJson?.result) return null;

            const redeemRes = await fetch('https://cap.hexa.su/15d2cf0395/redeem', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...chHeaders },
                body: JSON.stringify(encJson.result),
                signal: AbortSignal.timeout(3000)
            });
            if (!redeemRes.ok) return null;
            const redeem = (await redeemRes.json()) as any;
            if (typeof redeem?.token === 'string' && redeem.token.length > 0) {
                hexaCapState = {
                    token: redeem.token,
                    remainingUses: 14,
                    expiresAt: Date.now() + 4 * 60 * 1000
                };
                return redeem.token;
            }
        } catch {}
        return null;
    })();

    try {
        return await hexaCapInFlight;
    } finally {
        hexaCapInFlight = null;
    }
}

export async function resolveHexaNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;

    const rawItemsPromise = cachedSingleFlight(
        `hexa:${segmentKey}`,
        async () => {
            const list: Array<{ serverName: string; url: string; quality: string }> = [];
            try {
                const capToken = await getHexaCapToken();
                if (!capToken) return list;

                const apiKey = crypto.randomBytes(32).toString('hex');
                const endpoint = media.type === 'tv'
                    ? `https://theemoviedb.hexa.su/api/tmdb/tv/${media.tmdbId}/season/${season}/episode/${episode}/images`
                    : `https://theemoviedb.hexa.su/api/tmdb/movie/${media.tmdbId}/images`;

                const encRes = await fetch(endpoint, {
                    headers: {
                        'User-Agent': DEFAULT_UA,
                        'Referer': 'https://hexa.su/',
                        'Origin': 'https://hexa.su',
                        'Accept': 'text/plain',
                        'X-Fingerprint-Lite': 'e9136c41504646444',
                        'X-Cap-Token': capToken,
                        'X-Api-Key': apiKey
                    },
                    signal: AbortSignal.timeout(5200)
                });
                if (!encRes.ok) {
                    if (encRes.status === 403 || encRes.status === 401) {
                        hexaCapState = null;
                    }
                    return list;
                }
                const encText = await encRes.text();
                if (!encText) return list;

                const decRes = await fetch(`${ENC_DEC_API}/dec-hexa`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: encText, key: apiKey }),
                    signal: AbortSignal.timeout(3000)
                });
                if (!decRes.ok) return list;
                const decJson = (await decRes.json()) as any;
                const rawSources = decJson?.result?.sources;
                if (!Array.isArray(rawSources)) return list;

                for (const s of rawSources) {
                    if (!s?.url || typeof s.url !== 'string') continue;
                    const srvRaw = String(s.server || s.name || 'Alpha');
                    const srvName = srvRaw.charAt(0).toUpperCase() + srvRaw.slice(1);
                    if (!isCleanEnglishStream(s.url, srvName, s.quality)) continue;
                    list.push({
                        serverName: srvName,
                        url: s.url,
                        quality: s.quality && s.quality !== 'auto' ? String(s.quality) : '1080p'
                    });
                }
            } catch {}
            return list;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const rawItems = await Promise.race([
        rawItemsPromise,
        new Promise<Array<{ serverName: string; url: string; quality: string }>>((resolve) =>
            setTimeout(() => resolve([]), Math.min(Math.max(timeoutMs, 3500), 5000))
        )
    ]);

    const sources: Source[] = [];
    for (const item of rawItems) {
        const proxiedUrl = createProxyFn(item.url, {
            'User-Agent': DEFAULT_UA,
            'Referer': 'https://hexa.su/',
            'Origin': 'https://hexa.su'
        });
        sources.push({
            url: proxiedUrl,
            quality: item.quality,
            type: getSourceType(item.url, true),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles: [] };
}

/**
 * Resolves native 2-stage encrypted streams from vidup.to (Euro, CineX, Zenith, Premier, Eclipse)
 */
export async function resolveVidupNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4600
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const BASE = 'https://vidup.to';

    const rawItemsPromise = cachedSingleFlight(
        `vidup:${segmentKey}`,
        async () => {
            const list: Array<{ serverName: string; url: string; mp4: boolean; is4k: boolean; tracks: any[] }> = [];
            try {
                const embedUrl = media.type === 'tv'
                    ? `${BASE}/tv/${media.tmdbId}/${season}/${episode}/`
                    : `${BASE}/movie/${media.tmdbId}/`;

                const pageRes = await fetch(embedUrl, {
                    headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}/` },
                    signal: AbortSignal.timeout(4000)
                });
                if (!pageRes.ok) return list;

                const html = await pageRes.text();
                const token = (
                    html.match(/\\"en\\":\\"([a-zA-Z0-9_-]+)\\"/) ||
                    html.match(/"en":"([a-zA-Z0-9_-]+)"/) ||
                    html.match(/"en":"([^"]+)"/)
                )?.[1];
                if (!token) return list;

                const xhrHeaders = {
                    'User-Agent': DEFAULT_UA,
                    'Referer': `${BASE}/`,
                    'X-Requested-With': 'XMLHttpRequest'
                };

                const s1Res = await fetch(`${ENC_DEC_API}/enc-vidup?text=${encodeURIComponent(token)}&stage=1`, {
                    signal: AbortSignal.timeout(2500)
                });
                const s1Json = (await s1Res.json()) as any;
                if (s1Json.status !== 200 || !s1Json.result?.stage1) return list;

                const { stage1: stage1Url, token: token1 } = s1Json.result;
                const p1Res = await fetch(stage1Url, {
                    method: 'POST',
                    headers: { ...xhrHeaders, 'X-CSRF-Token': token1 },
                    signal: AbortSignal.timeout(2500)
                });
                if (!p1Res.ok) {
                    if (p1Res.status === 404 || p1Res.status === 403) {
                        negativeCache.set(`vidup:${segmentKey}`, Date.now() + 2 * 60 * 1000);
                    }
                    return list;
                }
                const text1 = await p1Res.text();
                if (!text1) return list;

                const s2Res = await fetch(`${ENC_DEC_API}/enc-vidup?text=${encodeURIComponent(text1)}&stage=2`, {
                    signal: AbortSignal.timeout(2500)
                });
                const s2Json = (await s2Res.json()) as any;
                if (s2Json.status !== 200 || !s2Json.result?.servers) return list;

                const { servers: serversUrl, stream: streamUrl, token: token2 } = s2Json.result;
                const srvRes = await fetch(serversUrl, {
                    method: 'POST',
                    headers: { ...xhrHeaders, 'X-CSRF-Token': token2 },
                    signal: AbortSignal.timeout(2500)
                });
                const serversEnc = await srvRes.text();

                const decSrvRes = await fetch(`${ENC_DEC_API}/dec-vidup`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: serversEnc }),
                    signal: AbortSignal.timeout(2500)
                });
                const decSrvJson = (await decSrvRes.json()) as any;
                const servers = Array.isArray(decSrvJson.result) ? decSrvJson.result.slice(0, 6) : [];

                const resolved = await Promise.allSettled(servers.map(async (srv: any) => {
                    if (!srv?.data) return null;
                    try {
                        const strRes = await fetch(`${streamUrl}/${srv.data}`, {
                            method: 'POST',
                            headers: { ...xhrHeaders, 'X-CSRF-Token': token2 },
                            signal: AbortSignal.timeout(2800)
                        });
                        const strEnc = await strRes.text();
                        const decStrRes = await fetch(`${ENC_DEC_API}/dec-vidup`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ text: strEnc }),
                            signal: AbortSignal.timeout(2500)
                        });
                        const streamData = (await decStrRes.json()) as any;
                        const res = streamData?.result;
                        if (!res?.url || !isCleanEnglishStream(res.url, srv.name)) return null;
                        return {
                            serverName: srv.name || 'Euro',
                            url: String(res.url),
                            mp4: Boolean(res.mp4),
                            is4k: Boolean(res['4kAvailable']),
                            tracks: Array.isArray(res.tracks) ? res.tracks : []
                        };
                    } catch {
                        return null;
                    }
                }));

                for (const r of resolved) {
                    if (r.status === 'fulfilled' && r.value) {
                        list.push(r.value);
                    }
                }
            } catch {}
            return list;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const rawItems = await Promise.race([
        rawItemsPromise,
        new Promise<Array<{ serverName: string; url: string; mp4: boolean; is4k: boolean; tracks: any[] }>>((resolve) =>
            setTimeout(() => resolve([]), Math.min(Math.max(timeoutMs, 3800), 5400))
        )
    ]);

    const sources: Source[] = [];
    const subtitles: Subtitle[] = [];
    const reqHeaders = {
        'User-Agent': DEFAULT_UA,
        'Referer': `${BASE}/`,
        'Origin': BASE
    };

    const verifiedItems = await Promise.all(rawItems.map(async (item) => {
        for (const t of item.tracks) {
            if (t?.file && typeof t.file === 'string' && t.file.startsWith('http')) {
                subtitles.push({
                    url: t.file,
                    language: (t.label || 'en').slice(0, 2).toLowerCase(),
                    label: t.label || 'English',
                    format: 'vtt'
                } as Subtitle);
            }
        }
        const ok = await verifyPlayableStream(item.url, reqHeaders, 2400);
        return ok ? item : null;
    }));

    for (const item of verifiedItems) {
        if (!item) continue;
        let finalUrl = item.url;
        if (
            !item.mp4 ||
            finalUrl.includes('goldenkite.top') ||
            finalUrl.includes('zenoak.top') ||
            finalUrl.includes('peakpine.top')
        ) {
            finalUrl = createProxyFn(finalUrl, reqHeaders);
        }

        const quality = item.is4k || item.serverName.includes('4K') ? '4K' : '1080p';
        sources.push({
            url: finalUrl,
            quality,
            type: getSourceType(item.url, !item.mp4),
            server: item.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${item.serverName})`,
                id: `${providerId}-${item.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }

    return { sources, subtitles };
}

/**
 * Resolves clean, unwrapped English streams from RiveStream with strict filtering and single-flight caching.
 */
export async function resolveRiveStreamClean(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3200
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;

    const cacheKey = `rivestream:${segmentKey}`;
    const sharedPromise = cachedSingleFlight(
        cacheKey,
        async () => {
            try {
                const data: any = await Promise.race([
                    rivestream.fetchSources(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500))
                ]);
                if (data && Array.isArray(data.sources) && data.sources.length > 0) {
                    return data;
                }
            } catch {}
            negativeCache.set(cacheKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
            return null;
        },
        (val) => Boolean(val && Array.isArray(val.sources) && val.sources.length > 0)
    );

    const callerTimeout = Math.min(Math.max(timeoutMs, 1800), 3400);
    const rawData = await Promise.race([
        sharedPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), callerTimeout))
    ]);

    const sources: Source[] = [];
    const seen = new Set<string>();

    if (rawData && Array.isArray(rawData.sources)) {
        const defaultHeaders = rawData.headers || {};
        for (const src of rawData.sources) {
            if (!src?.url) continue;
            if (!isCleanEnglishStream(src.url, src.server, src.quality)) continue;
            if (seen.has(src.url)) continue;
            seen.add(src.url);

            const streamHeaders = src.headers || defaultHeaders;
            const unwrappedUrl = unwrapAndBuildProxyUrl(
                src.url,
                streamHeaders,
                createProxyFn
            );

            const sLabel = src.server || 'Mirage';
            sources.push({
                url: unwrappedUrl,
                quality: src.quality || '1080p',
                type: getSourceType(src.url, src.isM3U8),
                server: sLabel,
                audioTracks: [{ language: 'en', label: 'English' }],
                provider: {
                    name: `${providerName} (${sLabel})`,
                    id: `${providerId}-${sLabel.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                }
            });
        }
    }

    return sources;
}

/**
 * Resolves Icefy (play.xpass.top) encrypted server lists incrementally with single-flight caching.
 */
export async function resolveIcefyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3800
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const BASE = 'https://play.xpass.top';
    const DEFAULT_BUILD_ID = 'spv3-build-1787821613-50e5fc97c9dce367';
    const embedPath = media.type === 'tv'
        ? `/e/tv/${media.tmdbId}/${season}/${episode}?autostart=true`
        : `/e/movie/${media.tmdbId}?autostart=true`;
    const cacheKey = `icefy:${segmentKey}`;

    const cached = upstreamCache.get(cacheKey);
    let resolvedPayload: { items: Array<{ serverName: string; file: string }>; subs: Subtitle[] };

    if (cached && cached.expiresAt > Date.now()) {
        resolvedPayload = cached.data;
    } else {
        const partialItems: Array<{ serverName: string; file: string }> = [];
        const partialSubs: Subtitle[] = [];
        const fullJob = cachedSingleFlight(
            cacheKey,
            async () => {
                const items: Array<{ serverName: string; file: string }> = [];
                const subs: Subtitle[] = [];
                try {
                    const embedRes = await fetch(`${BASE}${embedPath}`, {
                        headers: { 'User-Agent': DEFAULT_UA, 'Referer': 'https://embed.icefy.top/' },
                        signal: AbortSignal.timeout(3000)
                    });
                    if (!embedRes.ok) return { items, subs };
                    const embedHtml = await embedRes.text();
                    const dataUrl = embedHtml.match(/var\s+dataUrl\s*=\s*"([^"]+)"/)?.[1];
                    const buildId = embedHtml.match(/spv3-build-[a-z0-9-]+/i)?.[0] || DEFAULT_BUILD_ID;

                    const subUrl = embedHtml.match(/var\s+suburl\s*=\s*"([^"]+)"/)?.[1];
                    if (subUrl) {
                        fetch(subUrl, { signal: AbortSignal.timeout(1800) })
                            .then((r) => (r.ok ? r.json() : null))
                            .then((arr: any) => {
                                if (!Array.isArray(arr)) return;
                                for (const s of arr) {
                                    if (s?.url && s?.language) {
                                        const u = s.url.startsWith('http') ? s.url : `https://sub.1x2.space${s.url}`;
                                        const entry = { url: u, label: s.label || s.language || 'English', format: 'vtt' as const };
                                        subs.push(entry);
                                        partialSubs.push(entry);
                                    }
                                }
                            })
                            .catch(() => {});
                    }

                    if (!dataUrl) return { items, subs };
                    const dataRes = await fetch(`${BASE}${dataUrl}`, {
                        headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}${embedPath}` },
                        signal: AbortSignal.timeout(2600)
                    });
                    if (!dataRes.ok) return { items, subs };
                    const encryptedText = (await dataRes.text()).trim();
                    const parsedDataUrl = new URL(dataUrl, 'https://data.invalid');
                    const token = parsedDataUrl.searchParams.get('token');
                    if (!token || encryptedText.length <= 28) return { items, subs };

                    const hashInput = `spv3-data-response|${buildId}|${parsedDataUrl.pathname}|${token}`;
                    const key = crypto.createHash('sha256').update(hashInput).digest();
                    let b64 = encryptedText.replace(/-/g, '+').replace(/_/g, '/');
                    while (b64.length % 4 !== 0) b64 += '=';
                    const rawBuffer = Buffer.from(b64, 'base64');
                    const decipher = crypto.createDecipheriv('aes-256-gcm', key, rawBuffer.subarray(0, 12));
                    decipher.setAuthTag(rawBuffer.subarray(rawBuffer.length - 16));
                    const serverList = JSON.parse(decipher.update(rawBuffer.subarray(12, rawBuffer.length - 16), undefined, 'utf8') + decipher.final('utf8'));

                    if (!Array.isArray(serverList)) return { items, subs };
                    // Include TOK and LUL (verified working), prioritize fastest clean HLS servers, verify 3-hop playback
                    const targets = serverList
                        .filter((s: any) => s?.url && /^(TOK|TIK|VIP|FIL|LUL|WIS|BOX|FEB|ARA)/i.test(String(s.name || '')))
                        .sort((a: any, b: any) => {
                            const score = (n: string) => (/^(TOK|TIK|LUL)/i.test(n) ? 0 : /^(VIP|FIL)/i.test(n) ? 1 : 2);
                            return score(String(a.name)) - score(String(b.name));
                        })
                        .slice(0, 14);

                    const streamCheckHeaders = {
                        'User-Agent': DEFAULT_UA,
                        'Referer': `${BASE}/`
                    };
                    const seenFiles = new Set<string>();
                    await Promise.allSettled(targets.map(async (srv: any) => {
                        try {
                            const plRes = await fetch(`${BASE}${srv.url}`, {
                                headers: { 'User-Agent': DEFAULT_UA, 'Referer': `${BASE}${embedPath}` },
                                signal: AbortSignal.timeout(2400)
                            });
                            if (!plRes.ok) return;
                            const plData = (await plRes.json()) as any;
                            const file = plData?.playlist?.[0]?.sources?.[0]?.file || plData?.sources?.[0]?.file || plData?.file;
                            if (!file || typeof file !== 'string' || !file.startsWith('http')) return;
                            if (seenFiles.has(file) || !isCleanEnglishStream(file, srv.name)) return;
                            seenFiles.add(file);

                            const playable = await verifyPlayableStream(file, streamCheckHeaders, 2400);
                            if (!playable) return;

                            const entry = { serverName: String(srv.name || 'HD'), file };
                            items.push(entry);
                            partialItems.push(entry);
                        } catch {}
                    }));
                } catch {}
                return { items, subs };
            },
            (val) => Boolean(val && Array.isArray(val.items) && val.items.length > 0)
        );

        const settled = await Promise.race([
            fullJob,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 2600), 4600)))
        ]);
        resolvedPayload = settled && settled.items.length > 0 ? settled : { items: partialItems, subs: partialSubs };
    }

    const streamHeaders = {
        'User-Agent': DEFAULT_UA,
        'Referer': `${BASE}/`
    };
    const sources: Source[] = [];
    const seen = new Set<string>();
    for (const it of resolvedPayload.items) {
        if (seen.has(it.file)) continue;
        seen.add(it.file);
        const isM3U8 = it.file.includes('.m3u8') || it.file.includes('master.txt') || it.file.includes('index.txt') || it.file.includes('/playlist/') || it.file.includes('/proxy2/');
        sources.push({
            url: createProxyFn(it.file, streamHeaders),
            quality: '1080p',
            type: isM3U8 ? 'hls' : getSourceType(it.file, isM3U8),
            server: it.serverName,
            audioTracks: [{ language: 'en', label: 'English' }],
            provider: {
                name: `${providerName} (${it.serverName})`,
                id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
            }
        });
    }
    return { sources, subtitles: resolvedPayload.subs };
}

/**
 * Resolves native CinemaArmy (Baker / IPCloud / DCloud) streams with single-flight caching.
 */
const CA_HMAC_SECRET = 'a2cfc9eaa2a3690b5d4f6b5f958dbdeae52a097283d375bd253ee7c7062524f5';
const CA_XOR_KEY = 'f16a6b92fcd6eed3e9476297f893f2505c32f79bc6efef9b6c95496aa5914548';
const CA_BASE_URL = 'https://cinema.army';

export async function resolveCinemaArmyNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    timeoutMs: number = 3600
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const tmdbId = String(media.tmdbId);
    const isTv = media.type === 'tv';
    const segmentKey = isTv ? `tv:${tmdbId}:${season}:${episode}` : `movie:${tmdbId}`;

    const sharedPromise = cachedSingleFlight(
        `cinemaarmy:${segmentKey}`,
        async () => {
            const list: Array<{ name: string; url: string }> = [];
            try {
                const token = crypto.createHmac('sha256', CA_HMAC_SECRET).update(`${tmdbId}:${Math.floor(Date.now() / 60000)}`).digest('hex');
                const targets = isTv
                    ? [
                        { name: 'Baker', method: 'POST', endpoint: `/cookiebakers/tv/${tmdbId}/${season}/${episode}` },
                        { name: 'IPCloud', method: 'GET', endpoint: `/ipcloud/tv/${tmdbId}/${season}/${episode}` },
                        { name: 'DCloud', method: 'GET', endpoint: `/dcloud/tv/${tmdbId}/${season}/${episode}` }
                    ]
                    : [
                        { name: 'Baker', method: 'POST', endpoint: `/cookiebakers/movie/${tmdbId}` },
                        { name: 'IPCloud', method: 'GET', endpoint: `/ipcloud/movie/${tmdbId}` },
                        { name: 'DCloud', method: 'GET', endpoint: `/dcloud/movie/${tmdbId}` }
                    ];
                const referer = isTv
                    ? `${CA_BASE_URL}/watch?id=${tmdbId}&type=tv&season=${season}&episode=${episode}`
                    : `${CA_BASE_URL}/watch?id=${tmdbId}&type=movie`;

                const settled = await Promise.allSettled(targets.map(async (t) => {
                    try {
                        const res = await fetch(`${CA_BASE_URL}/api${t.endpoint}`, {
                            method: t.method,
                            headers: {
                                'Accept': 'application/json',
                                'User-Agent': DEFAULT_UA,
                                'Origin': CA_BASE_URL,
                                'X-Stream-Token': token,
                                'Referer': referer
                            },
                            signal: AbortSignal.timeout(3400)
                        });
                        if (!res.ok) return null;
                        const json = (await res.json()) as any;
                        const rawUrl = json?.stream?.url;
                        if (!rawUrl || typeof rawUrl !== 'string') return null;

                        let decodedUrl = rawUrl;
                        if (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
                            const raw = Buffer.from(rawUrl, 'base64').toString('binary');
                            let out = '';
                            for (let i = 0; i < raw.length; i++) {
                                out += String.fromCharCode(raw.charCodeAt(i) ^ CA_XOR_KEY.charCodeAt(i % 64));
                            }
                            decodedUrl = out;
                        }
                        if (!decodedUrl.startsWith('http') || !isCleanEnglishStream(decodedUrl, t.name)) return null;
                        return { name: t.name, url: decodedUrl };
                    } catch {
                        return null;
                    }
                }));
                for (const item of settled) {
                    if (item.status === 'fulfilled' && item.value) {
                        list.push(item.value);
                    }
                }
            } catch {}
            return list;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const items = await Promise.race([
        sharedPromise,
        new Promise<Array<{ name: string; url: string }>>((resolve) => setTimeout(() => resolve([]), Math.min(Math.max(timeoutMs, 2400), 4000)))
    ]);

    return items.map((t) => ({
        url: t.url,
        quality: '1080p',
        type: 'hls',
        server: t.name,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${t.name})`,
            id: `${providerId}-${t.name.toLowerCase()}`
        }
    } as Source));
}

/**
 * Resolves native MeowTV streams (api.meowtv.ru ticket + dec-meowtv + rezesubs VTT).
 */
export async function resolveMeowTvNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 4200
): Promise<{ sources: Source[]; subtitles: Subtitle[] }> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;
    const MT_BASE = 'https://api.meowtv.ru';
    const MT_HEADERS = {
        'User-Agent': DEFAULT_UA,
        'Origin': 'https://meowtv.ru',
        'Referer': 'https://meowtv.ru/'
    };
    const cacheKey = `meowtv:${segmentKey}`;
    const cached = upstreamCache.get(cacheKey);
    let payload: { items: Array<{ serverName: string; url: string; headers: Record<string, string> }>; subs: Subtitle[] };

    if (cached && cached.expiresAt > Date.now()) {
        payload = cached.data;
    } else {
        const partialItems: Array<{ serverName: string; url: string; headers: Record<string, string> }> = [];
        const partialSubs: Subtitle[] = [];

        const rawPayloadPromise = cachedSingleFlight(
            cacheKey,
            async () => {
                const items: Array<{ serverName: string; url: string; headers: Record<string, string> }> = [];
                const subs: Subtitle[] = [];
                const serverIds = ['english'];
                const streamPath = media.type === 'tv'
                    ? `/streams/tv/${media.tmdbId}/${season}/${episode}`
                    : `/streams/movie/${media.tmdbId}`;
                const subPath = media.type === 'tv'
                    ? `/subs/tv/${media.tmdbId}/${season}/${episode}`
                    : `/subs/movie/${media.tmdbId}`;

                const subsTask = fetch(`${MT_BASE}${subPath}`, {
                    headers: MT_HEADERS,
                    signal: AbortSignal.timeout(1800)
                })
                    .then((r) => (r.ok ? r.json() : null))
                    .then((arr: any) => {
                        if (!Array.isArray(arr)) return;
                        const seenSub = new Set<string>();
                        for (const s of arr) {
                            if (!s?.file || typeof s.file !== 'string' || !s.file.startsWith('http') || seenSub.has(s.file)) continue;
                            seenSub.add(s.file);
                            const entry = {
                                url: s.file,
                                language: String(s.label || 'English').slice(0, 2).toLowerCase(),
                                label: s.label || 'English',
                                format: s.file.endsWith('.srt') ? 'srt' : 'vtt'
                            } as Subtitle;
                            subs.push(entry);
                            partialSubs.push(entry);
                        }
                    })
                    .catch(() => {});

                const serverTasks = serverIds.map(async (srv) => {
                    try {
                        const tRes = await fetch(`${MT_BASE}/streams/ticket`, {
                            method: 'POST',
                            headers: MT_HEADERS,
                            signal: AbortSignal.timeout(2200)
                        });
                        if (!tRes.ok) return;
                        const tJson = (await tRes.json()) as any;
                        if (!tJson?.ticket) return;

                        const sRes = await fetch(`${MT_BASE}${streamPath}?s=${encodeURIComponent(srv)}`, {
                            headers: { ...MT_HEADERS, 'x-stream-ticket': tJson.ticket },
                            signal: AbortSignal.timeout(2800)
                        });
                        if (!sRes.ok) return;
                        const encData = await sRes.json();

                        const decRes = await fetch(`${ENC_DEC_API}/dec-meowtv`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ data: encData }),
                            signal: AbortSignal.timeout(2400)
                        });
                        if (!decRes.ok) return;
                        const decJson = (await decRes.json()) as any;
                        const candidate = decJson?.result?.streams?.[0] || decJson?.result;
                        const streamUrl = candidate?.url;
                        if (!streamUrl || typeof streamUrl !== 'string') return;
                        const srvLabel = srv === 'english' ? 'Meow English' : 'Meow Peak';
                        if (!isCleanEnglishStream(streamUrl, srvLabel)) return;

                        const streamHeaders: Record<string, string> = {
                            'User-Agent': DEFAULT_UA,
                            ...(candidate?.headers || {})
                        };
                        const playable = await verifyPlayableStream(streamUrl, streamHeaders, 2500);
                        if (!playable) return;

                        const entry = {
                            serverName: srvLabel,
                            url: streamUrl,
                            headers: streamHeaders
                        };
                        items.push(entry);
                        partialItems.push(entry);
                    } catch {}
                });

                await Promise.allSettled([subsTask, ...serverTasks]);
                return { items, subs };
            },
            (val) => Boolean(val && Array.isArray(val.items) && val.items.length > 0)
        );

        const settled = await Promise.race([
            rawPayloadPromise,
            new Promise<null>((resolve) =>
                setTimeout(() => resolve(null), Math.min(Math.max(timeoutMs, 2600), 4600))
            )
        ]);
        payload = settled && settled.items.length > 0 ? settled : { items: partialItems, subs: partialSubs };
    }

    const sources: Source[] = (payload?.items || []).map((it) => ({
        url: createProxyFn(it.url, it.headers),
        quality: '1080p',
        type: getSourceType(it.url, true),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
        }
    }));

    return { sources, subtitles: payload?.subs || [] };
}

/**
 * Single-flight verified wrapper around PurStream (free.finepulfe.xyz HLS/TS).
 */
export async function resolvePurstreamNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3600
): Promise<Source[]> {
    const { season, episode } = getMediaSeasonEpisode(media);
    const segmentKey = media.type === 'tv' ? `tv:${media.tmdbId}:${season}:${episode}` : `movie:${media.tmdbId}`;

    const rawItemsPromise = cachedSingleFlight(
        `purstream:${segmentKey}`,
        async () => {
            const items: Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }> = [];
            try {
                const data: any = await Promise.race([
                    purstream.fetchSources(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3800))
                ]);
                const hdrs = data?.headers || {};
                const checks = (data?.sources || []).map(async (src: any) => {
                    if (!src?.url || !isCleanEnglishStream(src.url, src.server, src.quality)) return null;
                    const ok = await verifyPlayableStream(src.url, src.headers || hdrs, 2200);
                    if (!ok) return null;
                    return {
                        serverName: src.server || 'PurStream HD',
                        url: src.url,
                        quality: src.quality || '1080p',
                        isM3U8: Boolean(src.isM3U8 || src.url.includes('.m3u8')),
                        headers: src.headers || hdrs
                    };
                });
                const settled = await Promise.all(checks);
                for (const s of settled) if (s) items.push(s);
            } catch {}
            return items;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const items = await Promise.race([
        rawItemsPromise,
        new Promise<Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }>>((resolve) =>
            setTimeout(() => resolve([]), Math.min(Math.max(timeoutMs, 2400), 4200))
        )
    ]);

    return items.map((it) => ({
        url: Object.keys(it.headers).length > 0 ? createProxyFn(it.url, it.headers) : it.url,
        quality: it.quality,
        type: getSourceType(it.url, it.isM3U8),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
        }
    } as Source));
}

/**
 * Single-flight verified wrapper around LMScript (movie AES HLS).
 */
export async function resolveLmscriptNative(
    media: ProviderMediaObject,
    providerId: string,
    providerName: string,
    createProxyFn: (url: string, headers?: Record<string, string>) => string,
    timeoutMs: number = 3600
): Promise<Source[]> {
    if (media.type === 'tv') return [];
    const { season, episode } = getMediaSeasonEpisode(media);

    const rawItemsPromise = cachedSingleFlight(
        `lmscript:movie:${media.tmdbId}`,
        async () => {
            const items: Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }> = [];
            try {
                const data: any = await Promise.race([
                    lmscript.fetchSources(media.tmdbId, media.type, season, episode),
                    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3800))
                ]);
                const hdrs = data?.headers || {};
                const checks = (data?.sources || []).map(async (src: any, idx: number) => {
                    if (!src?.url || !isCleanEnglishStream(src.url, src.server, src.quality)) return null;
                    const ok = await verifyPlayableStream(src.url, src.headers || hdrs, 2200);
                    if (!ok) return null;
                    return {
                        serverName: src.server || `AES Stream ${idx + 1}`,
                        url: src.url,
                        quality: src.quality || '1080p',
                        isM3U8: Boolean(src.isM3U8 || src.url.includes('.m3u8')),
                        headers: src.headers || hdrs
                    };
                });
                const settled = await Promise.all(checks);
                for (const s of settled) if (s) items.push(s);
            } catch {}
            return items;
        },
        (val) => Array.isArray(val) && val.length > 0
    );

    const items = await Promise.race([
        rawItemsPromise,
        new Promise<Array<{ serverName: string; url: string; quality: string; isM3U8: boolean; headers: Record<string, string> }>>((resolve) =>
            setTimeout(() => resolve([]), Math.min(Math.max(timeoutMs, 2400), 4200))
        )
    ]);

    return items.map((it, idx) => ({
        url: Object.keys(it.headers).length > 0 ? createProxyFn(it.url, it.headers) : it.url,
        quality: it.quality,
        type: getSourceType(it.url, it.isM3U8),
        server: it.serverName,
        audioTracks: [{ language: 'en', label: 'English' }],
        provider: {
            name: `${providerName} (${it.serverName})`,
            id: `${providerId}-${it.serverName.toLowerCase().replace(/[^a-z0-9]/g, '')}-${idx + 1}`
        }
    } as Source));
}

// Prewarm Hexa Cap PoW token at startup so first user request pays 0ms challenge latency
getHexaCapToken().catch(() => {});

export function prewarmSharedUpstreams(media: {
    tmdbId: string;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    title?: string;
    year?: number | string;
    imdbId?: string;
}): void {
    const season = Number(media.season || 1) || 1;
    const episode = Number(media.episode || 1) || 1;
    const segment = media.type === 'tv'
        ? `tv/${media.tmdbId}/${season}/${episode}`
        : `movie/${media.tmdbId}`;
    const mediaStub = {
        tmdbId: media.tmdbId,
        type: media.type,
        season,
        episode,
        s: season,
        e: episode,
        title: media.title || '',
        year: media.year || '',
        imdbId: media.imdbId || ''
    } as any;

    // Prewarm verified upstreams in parallel on clean sockets
    fetchVidnestBackendRaw('ophim', segment, 3500).catch(() => {});
    fetchVidnestBackendRaw('rpmvid', segment, 3500).catch(() => {});
    fetchVidnestBackendRaw('vidzee', segment, 3500).catch(() => {});
    resolveMeowTvNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 4200).catch(() => {});
    resolvePurstreamNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 3800).catch(() => {});
    resolveLmscriptNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 3800).catch(() => {});
    resolveVidupNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 4600).catch(() => {});
    resolveIcefyNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 4400).catch(() => {});
    resolveCinemaArmyNative(mediaStub, 'prewarm', 'Prewarm', 3800).catch(() => {});

    // Prewarm CineJoy once TMDB metadata (title/year/imdbId) is available
    if (media.title) {
        resolveCinejoyNative(mediaStub, 'prewarm', 'Prewarm', (u) => u, 4400).catch(() => {});
    }
}
