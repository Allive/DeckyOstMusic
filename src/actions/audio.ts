import { call } from '@decky/api'
import {
  YouTubeVideo,
  YouTubeInitialData,
  Audio,
  YouTubeVideoPreview
} from '../../types/YouTube'
import { Settings, defaultSettings } from '../hooks/useSettings'

const errorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

abstract class AudioResolver {
  protected lastError?: string

  getLastError(): string | undefined {
    return this.lastError
  }

  abstract getYouTubeSearchResults(
    searchTerm: string
  ): AsyncIterable<YouTubeVideoPreview>
  abstract getAudioUrlFromVideo(
    video: YouTubeVideo
  ): Promise<string | undefined>
  abstract downloadAudio(video: YouTubeVideo): Promise<boolean>

  async getAudio(
    appName: string
  ): Promise<{ videoId: string; audioUrl: string } | undefined> {
    const videos = this.getYouTubeSearchResults(appName + ' Theme Music')
    for await (const video of videos) {
      const audioUrl = await this.getAudioUrlFromVideo(video)
      if (audioUrl?.length) {
        return { audioUrl, videoId: video.id }
      }
    }
    return undefined
  }
}

class InvidiousAudioResolver extends AudioResolver {
  async getEndpoint() {
    const savedSettings = await call<[string, Settings], Settings>(
      'get_setting',
      'settings',
      defaultSettings
    )
    return savedSettings.invidiousInstance
  }

  async *getYouTubeSearchResults(
    searchTerm: string
  ): AsyncIterable<YouTubeVideoPreview> {
    this.lastError = undefined
    try {
      const encodedSearchTerm = `${encodeURIComponent(searchTerm)}`
      const endpoint = await this.getEndpoint()
      const res = await fetch(
        `${endpoint}/api/v1/search?type=video&page=1&q=${encodedSearchTerm}`
      )
      if (res.status === 200) {
        const results: YouTubeInitialData = await res.json()
        if (results.length) {
          yield* results
            .map((res) => ({
              title: res.title,
              id: res.videoId,
              thumbnail:
                res.videoThumbnails?.[0].url || 'https://i.ytimg.com/vi/0.jpg'
            }))
            .filter((res) => res.id.length)
        } else {
          this.lastError = 'No search results returned by Invidious.'
        }
      } else {
        this.lastError = `Invidious search failed (HTTP ${res.status}).`
      }
    } catch (err) {
      this.lastError = `Invidious search failed: ${errorMessage(err)}`
      console.debug(err)
    }
    return
  }

  async getAudioUrlFromVideo(video: YouTubeVideo): Promise<string | undefined> {
    this.lastError = undefined
    try {
      const endpoint = await this.getEndpoint()
      const res = await fetch(
        `${endpoint}/api/v1/videos/${encodeURIComponent(video.id)}?fields=adaptiveFormats`
      )
      if (res.status === 200) {
        const result = await res.json()
        const audioFormats: { adaptiveFormats: Audio[] } = result

        const audios = audioFormats.adaptiveFormats.filter((aud) =>
          aud.type?.includes('audio/webm')
        )
        const audio = audios.reduce((prev, current) => {
          return prev.audioSampleRate > current.audioSampleRate ? prev : current
        }, audios[0])
        if (audio?.url) return audio.url
        this.lastError = 'No compatible audio stream found in Invidious.'
        return undefined
      }
      this.lastError = `Invidious video request failed (HTTP ${res.status}).`
    } catch (err) {
      this.lastError = `Invidious audio resolution failed: ${errorMessage(err)}`
      console.log(err)
    }
    return undefined
  }

  async downloadAudio(video: YouTubeVideo): Promise<boolean> {
    this.lastError = undefined
    if (!video.url) {
      video.url = await this.getAudioUrlFromVideo(video)
      if (!video.url) {
        this.lastError =
          this.lastError || 'Could not resolve the audio stream URL.'
        return false
      }
    }
    try {
      await call<[string, string]>('download_url', video.url, video.id)
      return true
    } catch (e) {
      this.lastError = `Could not download audio: ${errorMessage(e)}`
      console.error(e)
      return false
    }
  }
}

class YtDlpAudioResolver extends AudioResolver {
  async *getYouTubeSearchResults(
    searchTerm: string
  ): AsyncIterable<YouTubeVideoPreview> {
    this.lastError = undefined
    try {
      await call<[string]>('search_yt', searchTerm)
      let result = await call<[], YouTubeVideoPreview | null>('next_yt_result')
      while (result) {
        yield result
        result = await call<[], YouTubeVideoPreview | null>('next_yt_result')
      }
      return
    } catch (err) {
      this.lastError = `YouTube search failed: ${errorMessage(err)}`
      console.error(err)
    }
    return
  }

  private async getBackendError(videoId: string): Promise<string | undefined> {
    try {
      const detail = await call<[string], string | null>(
        'get_download_error',
        videoId
      )
      return detail || undefined
    } catch {
      return undefined
    }
  }

  async getAudioUrlFromVideo(video: YouTubeVideo): Promise<string | undefined> {
    // Always go through the backend: search results carry a direct googlevideo
    // URL that the browser cannot play (YouTube rejects its open-ended Range
    // requests), while the backend returns a local data URL / downloads it.
    this.lastError = undefined
    try {
      const result = await call<[string], string | null>(
        'single_yt_url',
        video.id
      )
      if (result) return result
      this.lastError =
        (await this.getBackendError(video.id)) ||
        'Could not download or resolve audio for this video.'
      return undefined
    } catch (e) {
      const detail = await this.getBackendError(video.id)
      this.lastError = detail || `Audio download failed: ${errorMessage(e)}`
      console.error(e)
      return undefined
    }
  }

  async downloadAudio(video: YouTubeVideo): Promise<boolean> {
    this.lastError = undefined
    try {
      const result = await call<[string], boolean | null>(
        'download_yt_audio',
        video.id
      )
      // Older backends returned null on success; only an explicit false means
      // the download failed.
      if (result === false) {
        this.lastError =
          (await this.getBackendError(video.id)) ||
          'yt-dlp could not download this audio track.'
        return false
      }
      return true
    } catch (e) {
      const detail = await this.getBackendError(video.id)
      this.lastError = detail || `Download failed: ${errorMessage(e)}`
      console.error(e)
      return false
    }
  }
}

export function getResolver(useYtDlp: boolean): AudioResolver {
  if (useYtDlp) {
    return new YtDlpAudioResolver()
  } else {
    return new InvidiousAudioResolver()
  }
}

type InvidiousInstance = {
  flag: string
  region: string
  stats: {
    version: string
    software: {
      name: string
      version: string
      branch: string
    }
    openRegistrations: boolean
    usage: {
      users: {
        total: number
        activeHalfyear: number
        activeMonth: number
      }
    }
    metadata: {
      updatedAt: number
      lastChannelRefreshedAt: number
    }
    playback?: {
      totalRequests?: number
      successfulRequests?: number
      ratio?: number
    }
  } | null
  cors: boolean | null
  api: boolean | null
  type: string
  uri: string
  monitor: {
    token: string
    url: string
    alias: string
    last_status: number
    uptime: number
    down: boolean
    down_since: string | null
    up_since: string | null
    error: string | null
    period: number
    apdex_t: number
    string_match: string
    enabled: boolean
    published: boolean
    disabled_locations: string[]
    recipients: string[]
    last_check_at: string
    next_check_at: string
    created_at: string
    mute_until: string | null
    favicon_url: string
    custom_headers: Record<string, string>
    http_verb: string
    http_body: string
    ssl: {
      tested_at: string
      expires_at: string
      valid: boolean
      error: string | null
    }
  }
}

type InvidiousInstances = InvidiousInstance[]

export async function getInvidiousInstances(): Promise<
  { name: string; url: string }[]
> {
  try {
    const res = await fetch(
      'https://api.invidious.io/instances.json?&sort_by=users,health'
    )
    if (res.status === 200) {
      const instances: InvidiousInstances = (await res.json()).map(
        ([, instance]: [string, InvidiousInstance]) => instance
      )
      if (instances?.length) {
        return instances
          .filter((ins) => ins.type === 'https')
          .map((ins) => ({
            name: `${ins.flag} ${ins.monitor?.alias ?? ins.uri} | ${ins.stats?.usage.users.total} Users${
              ins.monitor?.uptime
                ? ` | Uptime: ${(ins.monitor.uptime / 100).toLocaleString(
                    'en',
                    {
                      style: 'percent'
                    }
                  )}`
                : ''
            }`,
            url: ins.uri
          }))
      }
    }
  } catch (err) {
    console.debug(err)
  }
  return []
}
