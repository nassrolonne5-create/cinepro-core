import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveVidlinkNative,
    resolveCinejoyNative,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class ConsumetFlixHQProvider extends BaseProvider {
    readonly id = 'consumet-flixhq';
    readonly name = 'FlixHQ';
    readonly enabled = true;
    readonly BASE_URL = 'https://flixhq.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://flixhq.to/'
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

        const [v2, vl, cj] = await Promise.all([
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'UpCloud Lamda', path: 'ophim' },
                    { name: 'VidCloud Prime', path: 'rpmvid' },
                    { name: 'Direct MKV', path: 'vidzee' }
                ],
                3000
            ).catch(() => ({ sources: [], subtitles: [] })),
            resolveVidlinkNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ).catch(() => ({ sources: [], subtitles: [] })),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ).catch(() => ({ sources: [], subtitles: [] }))
        ]);

        return {
            sources: mergeProviderSources(v2.sources, vl.sources, cj.sources),
            subtitles: v2.subtitles.length > 0 ? v2.subtitles : (vl.subtitles.length > 0 ? vl.subtitles : cj.subtitles),
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
