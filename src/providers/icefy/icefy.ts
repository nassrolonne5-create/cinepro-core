import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveIcefyNative,
    resolveVidnestV2,
    collectProviderTasks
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
        return this.getSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.getSources(media);
    }

    private async getSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        return collectProviderTasks([
            resolveIcefyNative(
                media,
                this.id.toLowerCase(),
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4000
            ),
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
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
