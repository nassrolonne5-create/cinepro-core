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
    resolveMeowTvNative,
    resolvePurstreamNative,
    resolveCinemaArmyNative,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class MeowTVProvider extends BaseProvider {
    readonly id = 'meowtv';
    readonly name = 'MeowTV';
    readonly enabled = true;
    readonly BASE_URL = 'https://meowtv.ru';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Origin': 'https://meowtv.ru',
        'Referer': 'https://meowtv.ru/'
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
        getMediaSeasonEpisode(media);

        const [meowSettled, purSettled, caSettled] = await Promise.allSettled([
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ),
            resolveCinemaArmyNative(media, this.id, this.name, 3600)
        ]);

        const meowSources = meowSettled.status === 'fulfilled' ? meowSettled.value.sources : ([] as Source[]);
        const meowSubs = meowSettled.status === 'fulfilled' ? meowSettled.value.subtitles : ([] as Subtitle[]);
        const purSources = purSettled.status === 'fulfilled' ? purSettled.value : ([] as Source[]);
        const caSources = caSettled.status === 'fulfilled' ? caSettled.value : ([] as Source[]);

        return {
            sources: mergeProviderSources(meowSources, purSources, caSources),
            subtitles: meowSubs,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
