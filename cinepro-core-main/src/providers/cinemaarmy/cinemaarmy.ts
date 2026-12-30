import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    getMediaSeasonEpisode,
    resolveCinemaArmyNative,
    resolveCinejoyNative,
    resolveVidnestV2,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class CinemaArmyProvider extends BaseProvider {
    readonly id = 'cinemaarmy';
    readonly name = 'CinemaArmy';
    readonly enabled = true;
    readonly BASE_URL = 'https://cinema.army';
    readonly HEADERS = {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Origin': 'https://cinema.army'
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
        try {
            getMediaSeasonEpisode(media);

            return await collectProviderTasks([
                resolveCinemaArmyNative(media, this.id, this.name, 3800),
                resolveCinejoyNative(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    4400
                ),
                resolveVidnestV2(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    [
                        { name: 'Army Lamda', path: 'ophim' },
                        { name: 'Army Prime', path: 'rpmvid' },
                        { name: 'Army MKV', path: 'vidzee' }
                    ],
                    3000
                )
            ], 4800);
        } catch {
            return { sources: [], subtitles: [], diagnostics: [] };
        }
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
