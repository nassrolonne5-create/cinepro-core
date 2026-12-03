import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import { getVidVaultToken } from '../../utils/vidvaultToken.js';
import {
    getMediaSeasonEpisode,
    isCleanEnglishStream,
    verifyPlayableStream,
    resolvePurstreamNative,
    resolveVidnestV2,
    resolveHexaNative,
    resolveRiveStreamClean,
    collectProviderTasks
} from '../../utils/vidnestV2.js';

export class VidVaultProvider extends BaseProvider {
    readonly id = 'vidvault';
    readonly name = 'VidVault';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidvault.to';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://vidvault.ru/',
        'Origin': 'https://vidvault.ru'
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
        const { season, episode } = getMediaSeasonEpisode(media);

        const vaultTask = (async () => {
            try {
                const token = await getVidVaultToken();
                if (!token) return [] as Source[];
                const bodyPayload = media.type === 'tv'
                    ? { type: 'tv', tmdbId: Number(media.tmdbId), season, episode }
                    : { type: 'movie', tmdbId: Number(media.tmdbId) };

                const res = await fetch(`${this.BASE_URL}/api/download-proxy`, {
                    method: 'POST',
                    headers: {
                        ...this.HEADERS,
                        'Content-Type': 'application/json',
                        'x-request-token': token
                    },
                    body: JSON.stringify(bodyPayload),
                    signal: AbortSignal.timeout(1800)
                });
                if (!res.ok) return [] as Source[];
                const data = (await res.json()) as any;
                const list: Source[] = [];
                const rawUrl = data?.mkvV2Data?.url || data?.mkvData?.url;
                if (rawUrl && isCleanEnglishStream(rawUrl, 'Master HD', '1080p')) {
                    if (await verifyPlayableStream(rawUrl, this.HEADERS, 2200)) {
                        const proxied = this.createProxyUrl(rawUrl, this.HEADERS);
                        list.push({
                            url: proxied,
                            quality: '1080p',
                            type: 'mp4',
                            server: 'Master HD',
                            audioTracks: [{ language: 'en', label: 'English' }],
                            provider: {
                                name: `${this.name} (Master HD)`,
                                id: `${this.id}-masterhd`
                            }
                        });
                    }
                }
                return list;
            } catch {
                return [] as Source[];
            }
        })();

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
                    { name: 'Vault Lamda', path: 'ophim' },
                    { name: 'Vault Prime', path: 'rpmvid' },
                    { name: 'Vault MKV', path: 'vidzee' }
                ],
                3000
            ),
            resolveHexaNative(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                4400
            ),
            vaultTask,
            resolveRiveStreamClean(
                media,
                this.id,
                this.name,
                (u, h) => this.createProxyUrl(u, h),
                2400
            )
        ], 4800);
    }

    async healthCheck(): Promise<boolean> {
        return true;
    }
}
