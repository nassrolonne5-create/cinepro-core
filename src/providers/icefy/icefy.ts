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
    resolveIcefyNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class IcefyProvider extends BaseProvider {
    readonly id = 'Icefy';
    readonly name = 'Icefy';
    readonly enabled = true;
    readonly BASE_URL = 'https://play.xpass.top';
    readonly EMBED_URL = 'https://embed.icefy.top';
    readonly HEADERS: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://embed.icefy.top/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.getSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.getSources(media),
            new Promise<ProviderResult>((resolve) =>
                setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800)
            )
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async getSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [nativeRes, v2Res] = await Promise.all([
            resolveIcefyNative(
                media,
                this.id.toLowerCase(),
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] })),
            resolveVidnestV2(
                media,
                this.id.toLowerCase(),
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Icefy Lamda', path: 'ophim' },
                    { name: 'Icefy Prime', path: 'rpmvid' },
                    { name: 'Icefy MKV', path: 'vidzee' }
                ],
                3000
            ).catch(() => ({ sources: [] as Source[], subtitles: [] as Subtitle[] }))
        ]);

        const merged = mergeProviderSources(nativeRes.sources, v2Res.sources);
        return {
            sources: merged,
            subtitles: nativeRes.subtitles.length > 0 ? nativeRes.subtitles : v2Res.subtitles,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
