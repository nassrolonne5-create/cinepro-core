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
    resolveCinemaArmyNative,
    resolveCinejoyNative,
    resolveVidnestV2,
    mergeProviderSources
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
        try {
            getMediaSeasonEpisode(media);

            const [nativeSettled, cjSettled, v2Settled] = await Promise.allSettled([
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
            ]);

            const nativeSources = nativeSettled.status === 'fulfilled' ? nativeSettled.value : ([] as Source[]);
            const cjSources = cjSettled.status === 'fulfilled' ? cjSettled.value.sources : ([] as Source[]);
            const cjSubs = cjSettled.status === 'fulfilled' ? cjSettled.value.subtitles : ([] as Subtitle[]);
            const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : ([] as Source[]);
            const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : ([] as Subtitle[]);

            const sources = mergeProviderSources(nativeSources, cjSources, v2Sources);
            return { sources, subtitles: [...cjSubs, ...v2Subs], diagnostics: [] };
        } catch {
            return { sources: [], subtitles: [], diagnostics: [] };
        }
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
