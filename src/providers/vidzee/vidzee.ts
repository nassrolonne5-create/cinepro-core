import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { vidzee } from 'kaizoku-core';
import { unwrapAndBuildProxyUrl } from '../rivestream/rivestream.js';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    verifyPlayableStream,
    resolveCinemaArmyNative,
    resolveVidnestV2,
    resolveRiveStreamClean,
    mergeProviderSources
} from '../../utils/vidnestV2.js';

export class VidzeeProvider extends BaseProvider {
    readonly id = 'vidzee';
    readonly name = 'VidZee';
    readonly enabled = true;
    readonly BASE_URL = '';
    readonly HEADERS = {};
    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) => setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800))
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return Promise.race([
            this.fetchSources(media),
            new Promise<ProviderResult>((resolve) => setTimeout(() => resolve({ sources: [], subtitles: [], diagnostics: [] }), 5800))
        ]).catch(() => ({ sources: [], subtitles: [], diagnostics: [] }));
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        const { season, episode } = getMediaSeasonEpisode(media);
        const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

        const [nativeSettled, v2Settled, caSettled, riveSettled] = await Promise.allSettled([
            (async () => {
                const sources: Source[] = [];
                try {
                    const data: any = await Promise.race([
                        vidzee.fetchSources(media.tmdbId, media.type, season, episode),
                        timeout(2800)
                    ]);
                    const headers = data?.headers || {};
                    const checks = (data?.sources || []).map(async (src: any) => {
                        if (!src?.url || !isCleanEnglishStream(src.url, src.server, src.quality)) {
                            return null;
                        }
                        const srcHeaders = src.headers || headers;
                        const ok = await verifyPlayableStream(src.url, srcHeaders, 2200);
                        if (!ok) return null;

                        const url = unwrapAndBuildProxyUrl(
                            src.url,
                            srcHeaders,
                            (u, h) => this.createProxyUrl(u, h)
                        );
                        const sName = src.server || 'TCloud';
                        return {
                            url,
                            quality: src.quality || '1080p',
                            type: src.isM3U8 || src.url.includes('.m3u8') ? 'hls' : 'mp4',
                            server: sName,
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (${sName})`,
                                id: `${this.id}-${sName.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                            }
                        } as Source;
                    });
                    const settled = await Promise.all(checks);
                    for (const s of settled) if (s) sources.push(s);
                } catch {}
                return sources;
            })(),
            resolveVidnestV2(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                [
                    { name: 'Direct MKV', path: 'vidzee' },
                    { name: 'Zee Lamda', path: 'ophim' },
                    { name: 'Zee Prime', path: 'rpmvid' }
                ],
                3000
            ),
            resolveCinemaArmyNative(media, this.id, this.name, 3600),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                2600
            )
        ]);

        const nativeSources = nativeSettled.status === 'fulfilled' ? nativeSettled.value : [];
        const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
        const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];
        const caSources = caSettled.status === 'fulfilled' ? caSettled.value : [];
        const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : [];

        return {
            sources: mergeProviderSources(nativeSources, v2Sources, caSources, riveSources),
            subtitles: v2Subs,
            diagnostics: []
        };
    }
}
