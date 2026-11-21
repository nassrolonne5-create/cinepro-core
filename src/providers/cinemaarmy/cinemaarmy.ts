import crypto from 'node:crypto';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveCinejoyNative,
    resolveVidupNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

const HMAC_SECRET = 'a2cfc9eaa2a3690b5d4f6b5f958dbdeae52a097283d375bd253ee7c7062524f5';
const XOR_KEY = 'f16a6b92fcd6eed3e9476297f893f2505c32f79bc6efef9b6c95496aa5914548';
const BASE_URL = 'https://cinema.army';

function generateStreamToken(tmdbId: string | number): string {
    const message = `${tmdbId}:${Math.floor(Date.now() / 1000 / 60)}`;
    return crypto.createHmac('sha256', HMAC_SECRET).update(message).digest('hex');
}

function decodeStreamUrl(enc: string): string {
    if (!enc || enc.startsWith('http://') || enc.startsWith('https://')) return enc;
    try {
        const raw = Buffer.from(enc, 'base64').toString('binary');
        let out = '';
        for (let i = 0; i < raw.length; i++) {
            out += String.fromCharCode(raw.charCodeAt(i) ^ XOR_KEY.charCodeAt(i % 64));
        }
        return out;
    } catch {
        return enc;
    }
}

export class CinemaArmyProvider extends BaseProvider {
    readonly id = 'cinemaarmy';
    readonly name = 'CinemaArmy';
    readonly enabled = true;
    readonly BASE_URL = BASE_URL;
    readonly HEADERS = {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Origin': BASE_URL
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        try {
            const { season, episode } = getMediaSeasonEpisode(media);
            const tmdbId = media.tmdbId;
            const token = generateStreamToken(tmdbId);
            const isTv = media.type === 'tv';

            const targets = isTv ? [
                { name: 'Baker', method: 'POST', endpoint: `/cookiebakers/tv/${tmdbId}/${season}/${episode}` },
                { name: 'IPCloud', method: 'GET', endpoint: `/ipcloud/tv/${tmdbId}/${season}/${episode}` },
                { name: 'DCloud', method: 'GET', endpoint: `/dcloud/tv/${tmdbId}/${season}/${episode}` }
            ] : [
                { name: 'Baker', method: 'POST', endpoint: `/cookiebakers/movie/${tmdbId}` },
                { name: 'IPCloud', method: 'GET', endpoint: `/ipcloud/movie/${tmdbId}` },
                { name: 'DCloud', method: 'GET', endpoint: `/dcloud/movie/${tmdbId}` }
            ];

            const referer = isTv
                ? `${BASE_URL}/watch?id=${tmdbId}&type=tv&season=${season}&episode=${episode}`
                : `${BASE_URL}/watch?id=${tmdbId}&type=movie`;

            const nativeTask = (async () => {
                const list: Source[] = [];
                const settled = await Promise.allSettled(targets.map(async (t) => {
                    try {
                        const res = await fetch(`${BASE_URL}/api${t.endpoint}`, {
                            method: t.method,
                            headers: {
                                ...this.HEADERS,
                                'X-Stream-Token': token,
                                'Referer': referer
                            },
                            signal: AbortSignal.timeout(1800)
                        });
                        if (!res.ok) return null;
                        const json = (await res.json()) as any;
                        const rawUrl = json?.stream?.url;
                        if (!rawUrl) return null;

                        const decodedUrl = decodeStreamUrl(rawUrl);
                        if (!decodedUrl || !decodedUrl.startsWith('http')) return null;

                        return {
                            url: decodedUrl,
                            quality: '1080p',
                            type: 'hls',
                            server: t.name,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (${t.name})`,
                                id: `${this.id}-${t.name.toLowerCase()}`
                            }
                        } as Source;
                    } catch {
                        return null;
                    }
                }));
                for (const item of settled) {
                    if (item.status === 'fulfilled' && item.value) {
                        list.push(item.value);
                    }
                }
                return list;
            })();

            const [nativeSettled, cjSettled, vidupSettled, v2Settled] = await Promise.allSettled([
                nativeTask,
                resolveCinejoyNative(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    4200
                ),
                resolveVidupNative(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    4600
                ),
                resolveVidnestV2(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    [
                        { name: 'Army Lamda', path: 'ophim' },
                        { name: 'Army MP4', path: 'moviesapi' }
                    ],
                    2400
                )
            ]);

            const nativeSources = nativeSettled.status === 'fulfilled' ? nativeSettled.value : ([] as Source[]);
            const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : ([] as Source[]);
            const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : ([] as Subtitle[]);
            const vidupSources = vidupSettled.status === 'fulfilled' ? vidupSettled.value.sources : ([] as Source[]);
            const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
            const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);

            const sources = mergeProviderSources(nativeSources, cjSources, vidupSources, v2Sources);
            return { sources, subtitles: [...cjSubs, ...v2Subs], diagnostics: [] };
        } catch {
            return { sources: [], subtitles: [], diagnostics: [] };
        }
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
