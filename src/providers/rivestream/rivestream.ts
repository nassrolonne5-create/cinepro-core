import { getSourceType } from '../../utils/streamType.js';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { rivestream } from 'kaizoku-core';

/**
 * Unwraps third-party proxy URLs (such as proxy.valhallastream.com/m3u8?url=...&headers=...)
 * and preserves the exact upstream headers required by the target CDN.
 */
export function unwrapAndBuildProxyUrl(
    rawUrl: string,
    fallbackHeaders: Record<string, string> | undefined,
    createProxyFn: (url: string, headers?: Record<string, string>) => string
): string {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.hostname.includes('valhallastream.com') && parsed.searchParams.get('url')) {
            const innerUrl = parsed.searchParams.get('url')!;
            const rawInnerHeaders = parsed.searchParams.get('headers');
            if (innerUrl.includes('cine4k.mpddash.workers.dev')) {
                // cine4k workers.dev returns HTTP 200 when no Referer header is sent
                return createProxyFn(innerUrl, {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                });
            }
            if (rawInnerHeaders) {
                try {
                    const innerHeaders = JSON.parse(rawInnerHeaders);
                    return createProxyFn(innerUrl, innerHeaders);
                } catch {}
            }
            return createProxyFn(innerUrl, fallbackHeaders);
        }
    } catch {}

    const lower = rawUrl.toLowerCase();
    if (lower.includes('cine4k.mpddash.workers.dev')) {
        return createProxyFn(rawUrl, {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        });
    }

    if (
        lower.includes('bluevelvet.space') ||
        lower.includes('fastcloud.live') ||
        (fallbackHeaders && Object.keys(fallbackHeaders).length > 0)
    ) {
        return createProxyFn(rawUrl, fallbackHeaders);
    }

    return rawUrl;
}

export class RivestreamProvider extends BaseProvider {
    readonly id = 'rivestream';
    readonly name = 'RiveStream';
    readonly enabled = true;
    readonly BASE_URL = 'https://www.rivestream.app';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': 'https://www.rivestream.app/'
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
            const {
                getMediaSeasonEpisode,
                resolveRiveStreamClean,
                resolveHexaNative,
                resolveVidnestV2,
                mergeProviderSources
            } = await import('../../utils/vidnestV2.js');

            getMediaSeasonEpisode(media);

            const [riveSettled, hexaSettled, v2Settled] = await Promise.allSettled([
                resolveRiveStreamClean(
                    media,
                    this.id,
                    this.name,
                    (u, h) => this.createProxyUrl(u, h),
                    2600
                ),
                resolveHexaNative(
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
                        { name: 'Mirage Lamda', path: 'ophim' },
                        { name: 'PrimeVids', path: 'rpmvid' },
                        { name: 'Citadel MKV', path: 'vidzee' }
                    ],
                    3000
                )
            ]);

            const riveSources = riveSettled.status === 'fulfilled' ? riveSettled.value : [];
            const hexaSources = hexaSettled.status === 'fulfilled' ? hexaSettled.value.sources : [];
            const v2Sources = v2Settled.status === 'fulfilled' ? v2Settled.value.sources : [];
            const v2Subs = v2Settled.status === 'fulfilled' ? v2Settled.value.subtitles : [];

            return {
                sources: mergeProviderSources(riveSources, hexaSources, v2Sources),
                subtitles: v2Subs,
                diagnostics: []
            };
        } catch {
            return { sources: [], subtitles: [], diagnostics: [] };
        }
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
