import { BaseProvider } from '@omss/framework';
import type { ProviderCapabilities, ProviderMediaObject, ProviderResult } from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolvePurstreamNative,
    resolveMeowTvNative,
    resolveVidnestV2,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class PurstreamProvider extends BaseProvider {
    readonly id = 'purstream';
    readonly name = 'PurStream';
    readonly enabled = true;
    readonly BASE_URL = 'https://purstream.bot';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://purstream.bot/',
        'Origin': 'https://purstream.bot'
    };
    readonly capabilities: ProviderCapabilities = { supportedContentTypes: ['movies', 'tv'] };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> { return this.fetchSources(media); }
    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> { return this.fetchSources(media); }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        return collectProviderTasks([
            resolvePurstreamNative(media, this.id, this.name, (u, h) => this.createProxyUrl(u, h), 3600),
            resolveMeowTvNative(media, this.id, this.name, (u, h) => this.createProxyUrl(u, h), 3800),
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
            )
        ], 4800);
    }
    async healthCheck(): Promise<boolean> { return true; }
}
