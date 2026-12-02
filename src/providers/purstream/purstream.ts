import { BaseProvider } from '@omss/framework';
import type { ProviderCapabilities, ProviderMediaObject, ProviderResult, Source } from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolvePurstreamNative,
    resolveMeowTvNative,
    resolveVidnestV2,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class PurstreamProvider extends BaseProvider {
    readonly id = 'purstream';
    readonly name = 'PurStream';
    readonly enabled = true;
    readonly BASE_URL = 'https://purstream.fun';
    readonly HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
    readonly capabilities: ProviderCapabilities = { supportedContentTypes: ['movies', 'tv'] };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> { return this.fetchSources(media); }
    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> { return this.fetchSources(media); }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        const [nativeSources, v2, meow] = await Promise.all([
            resolvePurstreamNative(media, this.id, this.name, (u, h) => this.createProxyUrl(u, h), 3600).catch(() => [] as Source[]),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'PurStream Lamda', path: 'ophim' },
                    { name: 'PurStream Prime', path: 'rpmvid' },
                    { name: 'PurStream MKV', path: 'vidzee' }
                ],
                2800
            ).catch(() => ({ sources: [] as Source[], subtitles: [] })),
            resolveMeowTvNative(media, this.id, this.name, (u, h) => this.createProxyUrl(u, h), 3800).catch(() => ({ sources: [] as Source[], subtitles: [] }))
        ]);

        const merged = mergeProviderSources(nativeSources, meow.sources, v2.sources);

        return {
            sources: merged,
            subtitles: meow.subtitles.length > 0 ? meow.subtitles : v2.subtitles,
            diagnostics: []
        };
    }
    async healthCheck(): Promise<boolean> { return true; }
}
