import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source
} from '@omss/framework';
import {
    CORE_SPORTS_CHANNELS,
    resolveCanonicalChannel,
    resolveChannelStreams
} from '../../iptv/liveSportsEngine.js';

export class IptvSportsProvider extends BaseProvider {
    readonly id = 'iptvsports';
    readonly name = 'IPTV Sports';
    readonly enabled = true;
    readonly BASE_URL = 'https://iptv-org.github.io';
    readonly HEADERS = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36'
    };

    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    private findMatchingChannel(media: ProviderMediaObject): string | null {
        const rawId = String(media.tmdbId || '').toLowerCase().trim().replace(/^live[-:]/, '');
        if (/^\d+$/.test(rawId) || /^tt\d+$/i.test(rawId)) {
            return null;
        }
        const title = String(media.title || '').toLowerCase().trim();

        const canonicalById = resolveCanonicalChannel(rawId);
        if (canonicalById) return canonicalById.id;

        if (title) {
            const canonicalByTitle = resolveCanonicalChannel(title);
            if (canonicalByTitle) return canonicalByTitle.id;

            const exactTitle = CORE_SPORTS_CHANNELS.find(
                (ch) =>
                    ch.name.toLowerCase() === title ||
                    ch.shortName.toLowerCase() === title
            );
            if (exactTitle) return exactTitle.id;

            // Sort by longest shortName first so "MBC Masr 2" or "HBO 2" never collides with "MBC Masr" or "HBO"
            const byPartial = [...CORE_SPORTS_CHANNELS]
                .sort((a, b) => b.shortName.length - a.shortName.length)
                .find((ch) => title.includes(ch.shortName.toLowerCase()));
            if (byPartial) return byPartial.id;
        }

        return null;
    }

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.resolveLiveSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.resolveLiveSources(media);
    }

    private async resolveLiveSources(media: ProviderMediaObject): Promise<ProviderResult> {
        const matchedChannelId = this.findMatchingChannel(media);
        if (!matchedChannelId) {
            return { sources: [], subtitles: [], diagnostics: [] };
        }

        const publicBaseUrl =
            process.env.PUBLIC_URL ||
            process.env.RENDER_EXTERNAL_URL ||
            process.env.DETECTED_PUBLIC_URL ||
            (this as any).proxyConfig?.proxyBaseUrl ||
            'http://localhost:3000';

        const resolved = await resolveChannelStreams(matchedChannelId, publicBaseUrl);
        if (!resolved.channel || resolved.sources.length === 0) {
            return { sources: [], subtitles: [], diagnostics: [] };
        }

        const sources: Source[] = resolved.sources.map((s) => ({
            url: s.url,
            masterUrl: s.masterUrl,
            type: 'hls',
            quality: s.quality,
            qualities: s.qualities,
            server: s.server,
            healthScore: s.healthScore,
            circuitState: s.circuitState,
            backupRole: s.backupRole,
            streamInfo: s.streamInfo,
            programTitle: s.programTitle,
            programSubtitle: s.programSubtitle,
            isLiveEvent: s.isLiveEvent,
            audioTracks: s.audioTracks,
            provider: {
                id: this.id,
                name: `${this.name} (${s.language.toUpperCase()})`
            },
            headers: s.headers || {}
        } as unknown as Source));

        return {
            sources,
            subtitles: [],
            diagnostics: []
        };
    }
}
