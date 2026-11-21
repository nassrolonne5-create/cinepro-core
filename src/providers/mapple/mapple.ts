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
    resolveVidupNative,
    resolveCinejoyNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class MappleProvider extends BaseProvider {
    readonly id = 'mapple';
    readonly name = 'Mapple';
    readonly enabled = true;
    readonly BASE_URL = 'https://mapple.uk';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://mapple.uk/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 6000)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 6000)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [vidupSettled, cjSettled, v2Settled] = await Promise.allSettled([
            resolveVidupNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4800
            ),
            resolveCinejoyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4200
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Mapple Lamda', path: 'ophim' },
                    { name: 'Mapple Prime', path: 'rpmvid' }
                ],
                2600
            )
        ]);

        const vidupSources = vidupSettled.status === 'fulfilled' ? vidupSettled.value.sources : ([] as Source[]);
        const vidupSubs = vidupSettled.status === 'fulfilled' ? vidupSettled.value.subtitles : ([] as Subtitle[]);
        const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : ([] as Source[]);
        const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : ([] as Subtitle[]);
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);

        return {
            sources: mergeProviderSources(vidupSources, cjSources, v2Sources),
            subtitles: [...vidupSubs, ...cjSubs, ...v2Subs],
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
