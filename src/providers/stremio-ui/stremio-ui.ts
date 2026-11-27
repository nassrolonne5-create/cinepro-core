import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { purstream } from 'kaizoku-core';
import { getSourceType } from '../../utils/streamType.js';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveCinejoyNative,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class StremioUIProvider extends BaseProvider {
    readonly id = 'stremio';
    readonly name = 'Stremio';
    readonly enabled = true;
    readonly BASE_URL = 'https://v3-cinemeta.strem.io';
    readonly HEADERS = {};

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

        const [v2Settled, purSettled, cjSettled] = await Promise.allSettled([
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'WebStreamr Lamda', path: 'ophim' },
                    { name: 'Nuvio Prime', path: 'rpmvid' },
                    { name: 'Stremio MKV', path: 'vidzee' }
                ],
                3000
            ),
            Promise.race([
                purstream.fetchSources(media.tmdbId, media.type, season, episode),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))
            ]),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            )
        ]);

        if (purSettled.status === 'fulfilled' && Array.isArray((purSettled.value as any)?.sources)) {
            for (const src of (purSettled.value as any).sources) {
                if (!src?.url) continue;
                purSources.push({
                    url: src.url,
                    quality: src.quality || '1080p',
                    type: getSourceType(src.url, src.isM3U8),
                    server: 'Direct HTTP',
                    audioTracks: [{ language: 'en', label: 'English' }],
                    provider: {
                        name: `${this.name} (Direct HTTP)`,
                        id: `${this.id}-directhttp`
                    }
                });
            }
        }

        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];
        const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : [];
        const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : [];

        return {
            sources: mergeProviderSources(purSources, v2Sources, cjSources),
            subtitles: v2Subs.length > 0 ? v2Subs : cjSubs,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
