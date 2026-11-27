import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveHexaNative,
    resolveVidlinkNative,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VidRiftProvider extends BaseProvider {
    readonly id = 'vidrift';
    readonly name = 'VidRift';
    readonly enabled = true;
    readonly BASE_URL = 'https://embed.vidrift.net';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://vidrift.net/',
        'Origin': 'https://vidrift.net'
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

        const [v2Settled, hexaSettled, vlSettled] = await Promise.allSettled([
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Rift Lamda', path: 'ophim' },
                    { name: 'Rift Prime', path: 'rpmvid' },
                    { name: 'Rift MKV', path: 'vidzee' }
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
            resolveVidlinkNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            )
        ]);

        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];
        const hexaSources = hexaSettled.status === 'fulfilled' ? hexaSettled.value.sources : [];
        const vlSources = vlSettled.status === 'fulfilled' ? vlSettled.value.sources : [];
        const vlSubs = vlSettled.status === 'fulfilled' ? vlSettled.value.subtitles : [];

        return {
            sources: mergeProviderSources(v2Sources, hexaSources, vlSources),
            subtitles: v2Subs.length > 0 ? v2Subs : vlSubs,
            diagnostics: []
        };
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
