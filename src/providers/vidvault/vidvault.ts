import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { purstream } from 'kaizoku-core';
import { getSourceType } from '../../utils/streamType.js';
import { getVidVaultToken } from '../../utils/vidvaultToken.js';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveHexaNative,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VidVaultProvider extends BaseProvider {
    readonly id = 'vidvault';
    readonly name = 'VidVault';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidvault.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://vidvault.ru/',
        'Origin': 'https://vidvault.ru'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        const { season, episode } = getMediaSeasonEpisode(media);
        const purSources: Source[] = [];

        const [purSettled, v2Settled, hexaSettled, vaultSettled, riveSettled] = await Promise.allSettled([
            Promise.race([
                purstream.fetchSources(media.tmdbId, media.type, season, episode),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))
            ]),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Vault Lamda', path: 'ophim' },
                    { name: 'Vault Prime', path: 'rpmvid' },
                    { name: 'Vault MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveHexaNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            (async () => {
                const token = await getVidVaultToken();
                if (!token) return [] as Source[];
                const bodyPayload = media.type === 'tv'
                    ? { type: 'tv', tmdbId: Number(media.tmdbId), season, episode }
                    : { type: 'movie', tmdbId: Number(media.tmdbId) };

                const res = await fetch(`${this.BASE_URL}/api/download-proxy`, {
                    method: 'POST',
                    headers: {
                        ...this.HEADERS,
                        'Content-Type': 'application/json',
                        'x-request-token': token
                    },
                    body: JSON.stringify(bodyPayload),
                    signal: AbortSignal.timeout(1800)
                });
                if (!res.ok) return [] as Source[];
                const data = (await res.json()) as any;
                const list: Source[] = [];
                const rawUrl = data?.mkvV2Data?.url || data?.mkvData?.url;
                if (rawUrl) {
                    const proxied = this.createProxyUrl(rawUrl, this.HEADERS);
                    list.push({
                        url: proxied,
                        quality: '1080p',
                        type: 'mp4',
                        server: 'Master HD',
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${this.name} (Master HD)`,
                            id: `${this.id}-masterhd`
                        }
                    });
                }
                return list;
            })(),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                2400
            )
        ]);

        if (purSettled.status === 'fulfilled' && Array.isArray((purSettled.value as any)?.sources)) {
            for (const src of (purSettled.value as any).sources) {
                if (!src?.url) continue;
                purSources.push({
                    url: src.url,
                    quality: src.quality || '1080p',
                    type: getSourceType(src.url, src.isM3U8),
                    server: 'Direct HLS',
                    audioTracks: [{ language: 'en', label: 'English' }],
                    provider: {
                        name: `${this.name} (Direct HLS)`,
                        id: `${this.id}-directhls`
                    }
                });
            }
        }

        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];
        const hexaSources = hexaSettled.status === 'fulfilled' ? hexaSettled.value.sources : [];
        const vaultSources = vaultSettled.status === 'fulfilled' ? vaultSettled.value : [];
        const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : [];

        return {
            sources: mergeProviderSources(purSources, v2Sources, hexaSources, vaultSources, riveSources),
            subtitles: v2Subs,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
