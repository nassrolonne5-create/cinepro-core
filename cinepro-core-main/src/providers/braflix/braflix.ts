import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveVidnestV2,
    resolveIcefyNative,
    resolvePurstreamNative,
    resolveMeowTvNative,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class BraflixProvider extends BaseProvider {
    readonly id = 'braflix';
    readonly name = 'Braflix';
    readonly enabled = true;
    readonly BASE_URL = 'https://braflix.dev';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://braflix.dev/'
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
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Braflix FlixHQ', path: 'flixhq' },
                    { name: 'Braflix MKV', path: 'vidzee' }
                ],
                4500
            ),
            resolveIcefyNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4800
            ),
            resolvePurstreamNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4500
            ),
            resolveMeowTvNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4800
            )
        ], 6500);
    }

    async healthCheck(): Promise<boolean> {
        try {
            const res = await fetch(this.BASE_URL, {
                method: 'HEAD',
                headers: this.HEADERS,
                signal: AbortSignal.timeout(3000)
            });
            return res.ok;
        } catch {
            return false;
        }
    }
}
