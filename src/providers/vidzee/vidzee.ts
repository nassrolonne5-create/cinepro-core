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
    collectVerifiedSources,
    collectProviderTasks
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
        return this.fetchSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.fetchSources(media);
    }

    private async fetchSources(media: ProviderMediaObject): Promise<ProviderResult> {
        const { season, episode } = getMediaSeasonEpisode(media);
        const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

        const nativeTask = (async () => {
            try {
                const data: any = await Promise.race([
                    vidzee.fetchSources(media.tmdbId, media.type, season, episode),
                    timeout(2800)
                ]);
                const headers = data?.headers || {};
                const checks = (data?.sources || []).map(async (src: any) => {
                    if (!src?.url) return null;
                    const rawServer = String(src.server || 'TCloud');
                    const normalizedServer =
                        rawServer.toLowerCase().includes('hindi') &&
                        (src.url.includes('hscow.com') || src.url.includes('fcxmb.com'))
                            ? 'Vega HD'
                            : rawServer;
                    if (!isCleanEnglishStream(src.url, normalizedServer, src.quality)) {
                        return null;
                    }
                    const srcHeaders = src.headers || headers;
                    const ok = await verifyPlayableStream(src.url, srcHeaders, 2800);
                    if (!ok) return null;

                    const url = unwrapAndBuildProxyUrl(
                        src.url,
                        srcHeaders,
                        (u, h) => this.createProxyUrl(u, h)
                    );
                    return {
                        url,
                        quality: src.quality && src.quality !== 'Auto' ? src.quality : '1080p',
                        type: src.isM3U8 || src.url.includes('.m3u8') ? 'hls' : 'mp4',
                        server: normalizedServer,
                        audioTracks: [{ language: 'en', label: 'English' }],
                        provider: {
                            name: `${this.name} (${normalizedServer})`,
                            id: `${this.id}-${normalizedServer.toLowerCase().replace(/[^a-z0-9]/g, '')}`
                        }
                    } as Source;
                });
                return await collectVerifiedSources<Source>(checks, 3200);
            } catch {}
            return [] as Source[];
        })();

        return collectProviderTasks([
            nativeTask,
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
                4000
            ),
            resolveCinemaArmyNative(media, this.id, this.name, 4000),
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                3600
            )
        ], 4800);
    }
}
