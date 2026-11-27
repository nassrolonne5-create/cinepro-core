import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveCinemaArmyNative,
    resolveVidlinkNative,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class ConsumetHiAnimeProvider extends BaseProvider {
    readonly id = 'consumet-hianime';
    readonly name = 'HiAnime';
    readonly enabled = true;
    readonly BASE_URL = 'https://hianime.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://hianime.to/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['tv', 'movies']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.extractSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.extractSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async extractSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [v2, caSources, vl] = await Promise.all([
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'MegaCloud Lamda', path: 'ophim' },
                    { name: 'VidStreaming Prime', path: 'rpmvid' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                3000
            ).catch(() => ({ sources: [], subtitles: [] })),
            resolveCinemaArmyNative(media, this.id, this.name, 3600).catch(() => []),
            resolveVidlinkNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ).catch(() => ({ sources: [], subtitles: [] }))
        ]);

        return {
            sources: mergeProviderSources(v2.sources, caSources, vl.sources),
            subtitles: v2.subtitles.length > 0 ? v2.subtitles : vl.subtitles,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
