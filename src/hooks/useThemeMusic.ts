import { useEffect, useState } from 'react'

import { getResolver } from '../actions/audio'

import { getCache, updateCache } from '../cache/musicCache'
import { useSettings } from '../hooks/useSettings'

const useThemeMusic = (appId: number) => {
  const { settings, isLoading: settingsLoading } = useSettings()
  const [audio, setAudio] = useState<{ videoId: string; audioUrl: string }>({
    videoId: '',
    audioUrl: ''
  })
  const appDetails = appStore.GetAppOverviewByGameID(appId)
  const appName = appDetails?.display_name?.replace(/(™|®|©)/g, '')

  useEffect(() => {
    let ignore = false
    async function getData() {
      const resolver = getResolver(settings.useYtDlp)
      const cache = await getCache(appId)
      if (cache?.videoId?.length == 0) {
        return setAudio({ videoId: '', audioUrl: '' })
      } else if (cache?.videoId?.length) {
        const newAudio = await resolver.getAudioUrlFromVideo({
          id: cache.videoId
        })
        if (newAudio?.length) {
          return setAudio({ videoId: cache.videoId, audioUrl: newAudio })
        }
        if (resolver.getLastError()) {
          console.error(
            '[GameThemeMusic] theme resolution failed:',
            resolver.getLastError()
          )
        }
      } else if (settings.defaultMuted) {
        return setAudio({ videoId: '', audioUrl: '' })
      } else {
        const newAudio = await resolver.getAudio(appName as string)
        if (ignore) {
          return
        }
        if (!newAudio?.audioUrl?.length) {
          if (resolver.getLastError()) {
            console.error(
              '[GameThemeMusic] theme search failed:',
              resolver.getLastError()
            )
          }
          return setAudio({ videoId: '', audioUrl: '' })
        }
        // Mirror the manual-selection path (selectNewAudio in changePage): when
        // downloads are enabled, also persist the auto-picked first result to
        // disk. Without this, leaving the default pick only ever streamed it and
        // nothing was downloaded.
        if (settings.downloadAudio) {
          const downloaded = await resolver.downloadAudio({
            id: newAudio.videoId,
            url: newAudio.audioUrl
          })
          if (!downloaded) {
            console.error(
              '[GameThemeMusic] theme download failed:',
              resolver.getLastError()
            )
          }
          if (ignore) {
            return
          }
        }
        await updateCache(appId, newAudio)
        return setAudio(newAudio)
      }
    }
    if (appName?.length && !settingsLoading) {
      getData()
    }
    return () => {
      ignore = true
    }
  }, [appName, settingsLoading])

  return {
    audio
  }
}

export default useThemeMusic
