import { useEffect, useMemo, useState } from 'react'
import { useAudioLoaderCompatState } from '../state/AudioLoaderCompatState'

const useAudioPlayer = (
  audioUrl: string | undefined
): {
  play: () => void
  pause: () => void
  stop: () => void
  setVolume: (volume: number) => void
  togglePlay: () => void
  isPlaying: boolean
  isReady: boolean
  error: string | null
} => {
  const { setOnThemePage, onAppPage } = useAudioLoaderCompatState()
  if (!onAppPage) {
    setOnThemePage(true)
  }

  const audioPlayer: HTMLAudioElement = useMemo(() => {
    const audio = new Audio()
    audio.preload = 'auto'
    return audio
  }, [])

  const [isPlaying, setIsPlaying] = useState(false)
  const [isReady, setIsReady] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onCanPlayThrough = () => {
      setIsReady(true)
      setOnThemePage(true)
    }
    const onError = () => {
      const mediaError = audioPlayer.error
      const message = mediaError
        ? `audio error ${mediaError.code}${
            mediaError.message ? `: ${mediaError.message}` : ''
          }`
        : 'unknown audio error'
      console.error('[GameThemeMusic] audio playback error:', message)
      setError(message)
      setIsReady(false)
      setIsPlaying(false)
    }
    audioPlayer.addEventListener('canplaythrough', onCanPlayThrough)
    audioPlayer.addEventListener('error', onError)
    return () => {
      audioPlayer.removeEventListener('canplaythrough', onCanPlayThrough)
      audioPlayer.removeEventListener('error', onError)
    }
  }, [audioPlayer])

  useEffect(() => {
    setError(null)
    if (audioUrl?.length) {
      audioPlayer.src = audioUrl
      audioPlayer.loop = true
      // Reset readiness so the play effect re-fires once the new source has
      // buffered. Without this, switching tracks (e.g. moving focus to another
      // game on the home page) leaves isReady stuck at true and the new track
      // never starts.
      setIsReady(false)
    } else {
      // Focused game has no theme — stop and release the previous source so it
      // doesn't keep playing over a game that should be silent.
      stop()
      audioPlayer.removeAttribute('src')
      setIsReady(false)
    }
  }, [audioUrl])

  useEffect(() => {
    return () => {
      unload()
    }
  }, [])

  function play() {
    if (!audioPlayer.src) return
    setError(null)
    setOnThemePage(true)
    setIsPlaying(true)
    try {
      const promise = audioPlayer.play()
      if (promise) {
        promise.catch((err) => {
          // AbortError is expected if playback is stopped/switched early.
          if (err?.name === 'AbortError') return
          console.error('[GameThemeMusic] audio play failed:', err)
          setError(err?.message || 'audio play failed')
          setIsPlaying(false)
        })
      }
    } catch (err) {
      console.error('[GameThemeMusic] audio play threw:', err)
      setError(err instanceof Error ? err.message : 'audio play failed')
      setIsPlaying(false)
    }
  }

  function pause() {
    if (!audioPlayer.paused && !audioPlayer.ended) {
      audioPlayer.pause()
    }
    setIsPlaying(false)
  }

  function stop() {
    if (!audioPlayer.paused || audioPlayer.currentTime > 0) {
      audioPlayer.pause()
      audioPlayer.currentTime = 0
    }
    setIsPlaying(false)
  }

  function togglePlay() {
    if (isPlaying) stop()
    else play()
  }

  function setVolume(newVolume: number) {
    audioPlayer.volume = newVolume
  }

  function unload() {
    stop()
    audioPlayer.removeAttribute('src')
    audioPlayer.load()
    setIsReady(false)
    setOnThemePage(false)
  }

  return {
    play,
    pause,
    stop,
    setVolume,
    togglePlay,
    isPlaying,
    isReady,
    error
  }
}

export default useAudioPlayer
