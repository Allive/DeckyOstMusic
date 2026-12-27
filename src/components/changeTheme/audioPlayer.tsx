import { DialogButton, Focusable } from '@decky/ui'
import { useEffect, useState } from 'react'
import useTranslations from '../../hooks/useTranslations'
import { getResolver } from '../../actions/audio'
import { YouTubeVideoPreview } from '../../../types/YouTube'
import { FaCheck } from 'react-icons/fa'
import Spinner from '../spinner'
import useAudioPlayer from '../../hooks/useAudioPlayer'
import { useSettings } from '../../hooks/useSettings'

export default function AudioPlayer({
  handlePlay,
  selected,
  selectNewAudio,
  video,
  volume
}: {
  video: YouTubeVideoPreview & { isPlaying: boolean }
  volume: number
  handlePlay: (startPlaying: boolean) => void
  selected: boolean
  selectNewAudio: (audio: {
    title: string
    videoId: string
    audioUrl: string
  }) => Promise<void>
}) {
  const t = useTranslations()
  const [loading, setLoading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [audioUrl, setAudio] = useState<string | undefined>()
  const [resolveError, setResolveError] = useState<string | null>(null)
  const { settings, isLoading: settingsLoading } = useSettings()

  const audioPlayer = useAudioPlayer(audioUrl)

  async function resolveAudioUrl(): Promise<string | undefined> {
    if (audioUrl?.length) return audioUrl
    const resolver = getResolver(settings.useYtDlp)
    setLoading(true)
    setResolveError(null)
    try {
      const res = await resolver.getAudioUrlFromVideo(video)
      if (res?.length) {
        setAudio(res)
        return res
      }
      setResolveError(resolver.getLastError() || t('playbackFailed'))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[GameThemeMusic] failed to resolve audio', err)
      setResolveError(message || t('playbackFailed'))
    } finally {
      setLoading(false)
    }
    return undefined
  }

  useEffect(() => {
    audioPlayer.setVolume(volume)
  }, [audioPlayer.isReady, volume, audioUrl])

  useEffect(() => {
    if (!audioUrl?.length) return
    if (video.isPlaying) {
      audioPlayer.play()
    } else {
      audioPlayer.stop()
    }
  }, [video.isPlaying, audioUrl, audioPlayer.isReady])

  // If playback fails, reset the parent's playing state so the card doesn't
  // stay stuck showing "Stop".
  useEffect(() => {
    if (audioPlayer.error && video.isPlaying) {
      handlePlay(false)
    }
  }, [audioPlayer.error])

  async function togglePlay() {
    if (video.isPlaying) {
      handlePlay(false)
      return
    }
    if (settingsLoading) return
    const url = await resolveAudioUrl()
    if (url?.length) {
      handlePlay(true)
    }
  }

  async function selectAudio() {
    if (!video.id.length || settingsLoading) return
    setDownloading(true)
    try {
      const url = await resolveAudioUrl()
      if (url?.length && video.id.length) {
        await selectNewAudio({
          title: video.title,
          videoId: video.id,
          audioUrl: url
        })
      }
    } finally {
      setDownloading(false)
    }
  }

  const errorDetail = resolveError || audioPlayer.error
  const hasError = Boolean(errorDetail)

  return (
    <div>
      <Focusable
        style={{
          background: 'var(--main-editor-bg-color)',
          borderRadius: '6px',
          display: 'grid',
          gridTemplateRows: 'max-content max-content max-content',
          overflow: 'hidden',
          padding: '10px',
          width: '230px'
        }}
      >
        <div
          style={{
            position: 'relative',
            width: '230px',
            height: 0,
            paddingBottom: '56.25%',
            overflow: 'hidden'
          }}
        >
          <img
            src={video.thumbnail}
            alt={video.title}
            style={{
              overflow: 'hidden',
              width: '230px',
              borderRadius: '6px',
              position: 'absolute',
              top: '50%',
              left: 0,
              transform: 'translateY(-50%)',
              height: 'auto'
            }}
          />
        </div>
        <p
          style={{
            color: 'var(--main-editor-text-color)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            width: '230px',
            height: '68px'
          }}
        >
          {video.title}
        </p>

        {loading || downloading ? (
          <div
            style={{
              height: '85px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            {downloading && <div>Downloading...</div>}
            <Spinner />
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              width: '230px'
            }}
          >
            <DialogButton
              onClick={togglePlay}
              disabled={loading || settingsLoading}
              focusable={!loading && !settingsLoading}
            >
              {video.isPlaying ? t('stop') : t('play')}
            </DialogButton>
            <div style={{ position: 'relative' }}>
              <DialogButton
                disabled={selected || loading || settingsLoading}
                focusable={!selected && !loading && !settingsLoading}
                onClick={selectAudio}
              >
                {selected
                  ? t('selected')
                  : settings.downloadAudio
                    ? t('download')
                    : t('select')}
              </DialogButton>
              {selected ? (
                <div
                  style={{
                    height: '20px',
                    width: '20px',
                    position: 'absolute',
                    bottom: '-6px',
                    right: '-6px',
                    background: '#59bf40',
                    borderRadius: '50%',
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  <FaCheck />
                </div>
              ) : (
                ''
              )}
            </div>
            {hasError && (
              <div
                title={errorDetail ?? undefined}
                style={{
                  color: '#e5a00d',
                  fontSize: '11px',
                  textAlign: 'center',
                  overflowWrap: 'anywhere',
                  lineHeight: 1.25,
                  maxHeight: '64px',
                  overflow: 'hidden'
                }}
              >
                <div>{t('playbackFailed')}</div>
                {errorDetail && errorDetail !== t('playbackFailed') && (
                  <div
                    style={{
                      opacity: 0.85,
                      fontSize: '10px',
                      marginTop: '2px'
                    }}
                  >
                    {errorDetail}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Focusable>
    </div>
  )
}
