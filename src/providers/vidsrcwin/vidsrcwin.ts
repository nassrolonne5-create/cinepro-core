import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolvePurstreamNative,
    resolveCinemaArmyNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidSrcWinProvider extends BaseProvider {
    readonly id = 'vidsrcwin';
    readonly name = 'VidSrcWin';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidsrc.win';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://vidsrc.win/'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        getMediaSeasonEpisode(media);

        return collectProviderTasks([
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            ),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Main Lamda', path: 'ophim' },
                    { name: 'Win Prime', path: 'rpmvid' },
                    { name: 'Win MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveCinemaArmyNative(media, this.id, this.name, 3600)
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
