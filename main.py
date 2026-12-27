import asyncio
import base64
import datetime
import glob
import json
import os
import ssl

import aiohttp
import certifi

import decky  # type: ignore
from settings import SettingsManager  # type: ignore


class Plugin:
    yt_process: asyncio.subprocess.Process | None = None
    # We need this lock to make sure the process output isn't read by two concurrent readers at once.
    yt_process_lock = asyncio.Lock()
    # Serialize downloads for the same video id (e.g. prefetch + page request).
    download_locks: dict[str, asyncio.Lock] = {}
    # Last download error per video id, exposed to the frontend for UI messages.
    download_errors: dict[str, str] = {}
    # Open file handle receiving the current yt-dlp process' stderr.
    yt_stderr_file = None
    music_path = f"{decky.DECKY_PLUGIN_RUNTIME_DIR}/music"
    cache_path = f"{decky.DECKY_PLUGIN_RUNTIME_DIR}/cache"
    ssl_context = ssl.create_default_context(cafile=certifi.where())
    _audio_mime_types = {
        "aac": "audio/aac",
        "flac": "audio/flac",
        "m4a": "audio/mp4",
        "mp3": "audio/mpeg",
        "mp4": "audio/mp4",
        "oga": "audio/ogg",
        "ogg": "audio/ogg",
        "opus": "audio/ogg",
        "wav": "audio/wav",
        "weba": "audio/webm",
        "webm": "audio/webm",
    }

    async def _main(self):
        self.settings = SettingsManager(
            name="config", settings_directory=decky.DECKY_PLUGIN_SETTINGS_DIR
        )

    async def _unload(self):
        # Add a check to make sure the process is still running before trying to terminate to avoid ProcessLookupError
        if self.yt_process is not None and self.yt_process.returncode is None:
            self.yt_process.terminate()
            # Wait for process to terminate.
            async with self.yt_process_lock:
                try:
                    # Allow up to 5 seconds for termination.
                    await asyncio.wait_for(self.yt_process.communicate(), timeout=5)
                except TimeoutError:
                    # Otherwise, send SIGKILL.
                    self.yt_process.kill()
        if self.yt_stderr_file is not None:
            self.yt_stderr_file.close()
            self.yt_stderr_file = None

    @staticmethod
    def _subprocess_env():
        # Decky's plugin_loader is a PyInstaller-frozen binary that exports
        # LD_LIBRARY_PATH pointing at its bundled (older) libs in /tmp/_MEI*.
        # Child processes like yt-dlp then load that stale libcrypto.so.3
        # instead of the system one, which breaks the system Python's _ssl
        # module (OPENSSL_3.3.0 not found) and makes yt-dlp exit immediately.
        # PyInstaller stashes the original value in LD_LIBRARY_PATH_ORIG, so
        # restore it (or drop the var entirely) for our children.
        env = dict(os.environ)
        lp_orig = env.get("LD_LIBRARY_PATH_ORIG")
        if lp_orig is not None:
            env["LD_LIBRARY_PATH"] = lp_orig
        else:
            env.pop("LD_LIBRARY_PATH", None)
        return env

    async def set_setting(self, key, value):
        self.settings.setSetting(key, value)

    async def get_setting(self, key, default):
        return self.settings.getSetting(key, default)

    async def search_yt(self, term: str):
        decky.logger.info("search_yt: term=%r", term)
        # Add a check to make sure the process is still running before trying to terminate to avoid ProcessLookupError
        if self.yt_process is not None and self.yt_process.returncode is None:
            self.yt_process.terminate()
            # Wait for process to terminate.
            async with self.yt_process_lock:
                await self.yt_process.communicate()
        yt_dlp_path = f"{decky.DECKY_PLUGIN_DIR}/bin/yt-dlp"
        # Capture yt-dlp's stderr to a file so failures inside the plugin's
        # (systemd) environment are inspectable. Writing to a file avoids any
        # risk of a stderr pipe filling up and deadlocking yt-dlp. Close any
        # handle left over from a previous search to avoid leaking fds.
        if self.yt_stderr_file is not None:
            self.yt_stderr_file.close()
        stderr_path = f"{decky.DECKY_PLUGIN_RUNTIME_DIR}/yt-dlp-stderr.log"
        self.yt_stderr_file = open(stderr_path, "w")
        self.yt_process = await asyncio.create_subprocess_exec(
            yt_dlp_path,
            f"ytsearch10:{term}",
            "-j",
            "-f",
            "bestaudio",
            "--match-filters",
            f"duration<?{20*60}",  # 20 minutes is too long.
            stdout=asyncio.subprocess.PIPE,
            stderr=self.yt_stderr_file,
            env=self._subprocess_env(),
            # The returned JSON can get rather big, so we set a generous limit of 10 MB.
            limit=10 * 1024**2,
        )
        decky.logger.info(
            "search_yt: spawned %s (pid=%s), stderr -> %s",
            yt_dlp_path,
            self.yt_process.pid,
            stderr_path,
        )

    async def next_yt_result(self):
        async with self.yt_process_lock:
            if not self.yt_process or not (output := self.yt_process.stdout):
                decky.logger.info("next_yt_result: no active process/stdout")
                return None
            line = (await output.readline()).strip()
            if not line:
                decky.logger.info(
                    "next_yt_result: empty line / EOF (returncode=%s)",
                    self.yt_process.returncode,
                )
                return None
            try:
                entry = json.loads(line)
            except Exception:
                decky.logger.exception(
                    "next_yt_result: failed to parse line: %r", line[:300]
                )
                return None
            try:
                info = self.entry_to_info(entry)
            except Exception:
                decky.logger.exception("next_yt_result: entry_to_info failed")
                return None
            decky.logger.info(
                "next_yt_result: id=%s title=%r", info.get("id"), info.get("title")
            )
            return info

    @staticmethod
    def entry_to_info(entry):
        # Newer yt-dlp builds don't always expose every key at the top level
        # (e.g. "thumbnail" can be missing), so use .get() to avoid a KeyError
        # that would abort the whole search and leave the UI list empty.
        video_id = entry.get("id")
        return {
            "title": entry.get("title") or video_id,
            "id": video_id,
            "thumbnail": entry.get("thumbnail")
            or (
                f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
                if video_id
                else ""
            ),
        }

    def local_match(self, id: str) -> str | None:
        local_matches = [
            x
            for x in glob.glob(f"{self.music_path}/{id}.*")
            if os.path.isfile(x) and not x.endswith((".part", ".ytdl"))
        ]
        if len(local_matches) == 0:
            return None
        if len(local_matches) > 1:
            decky.logger.warning(
                "local_match: multiple audio files found for %s: %s",
                id,
                local_matches,
            )
        return sorted(local_matches)[0]

    @staticmethod
    def _audio_data_url(path: str) -> str:
        # We cannot use local file paths in <audio> elements, so convert the
        # downloaded file to a base64 data URL with a proper MIME type.
        extension = path.rsplit(".", 1)[-1].lower()
        mime = Plugin._audio_mime_types.get(extension, f"audio/{extension}")
        with open(path, "rb") as file:
            encoded = base64.b64encode(file.read()).decode()
        return f"data:{mime};base64,{encoded}"

    @staticmethod
    def _summarize_error(stderr: str, returncode: int) -> str:
        lines = [
            line.strip()
            for line in stderr.splitlines()
            if line.strip() and not line.strip().startswith("WARNING")
        ]
        error_line = next(
            (line for line in reversed(lines) if line.startswith("ERROR")),
            lines[-1] if lines else "",
        )
        return error_line[:400] or f"yt-dlp exited with code {returncode}"

    async def get_download_error(self, id: str) -> str | None:
        return self.download_errors.get(id)

    async def single_yt_url(self, id: str):
        local_match = self.local_match(id)
        if local_match is None:
            # YouTube's direct format URLs now reject the open-ended Range
            # requests that browsers and <audio> send (HTTP 403), so download
            # the audio locally and return a data URL that can always be played.
            if not await self.download_yt_audio(id):
                self.download_errors.setdefault(
                    id, "Could not download audio for this video."
                )
                return None
            local_match = self.local_match(id)
            if local_match is None:
                self.download_errors[id] = (
                    "Downloaded audio file could not be found on disk."
                )
                return None
        return self._audio_data_url(local_match)

    async def download_yt_audio(self, id: str) -> bool:
        if self.local_match(id) is not None:
            # Already downloaded—there's nothing we need to do.
            self.download_errors.pop(id, None)
            return True
        os.makedirs(self.music_path, exist_ok=True)
        lock = self.download_locks.setdefault(id, asyncio.Lock())
        async with lock:
            if self.local_match(id) is not None:
                self.download_errors.pop(id, None)
                return True
            attempts = 4
            last_error = ""
            last_returncode = 0
            for attempt in range(1, attempts + 1):
                process = await asyncio.create_subprocess_exec(
                    f"{decky.DECKY_PLUGIN_DIR}/bin/yt-dlp",
                    f"{id}",
                    "-f",
                    "bestaudio",
                    "-o",
                    "%(id)s.%(ext)s",
                    "-P",
                    self.music_path,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                    env=self._subprocess_env(),
                )
                _, stderr = await process.communicate()
                if process.returncode == 0 and self.local_match(id) is not None:
                    self.download_errors.pop(id, None)
                    return True

                last_returncode = process.returncode
                last_error = stderr.decode(errors="replace").strip()[-1000:]
                # Remove the .part/.ytdl leftovers from the failed attempt so
                # they can never be mistaken for a finished download.
                for leftover in glob.glob(f"{self.music_path}/{id}.*"):
                    if leftover.endswith((".part", ".ytdl")):
                        try:
                            os.remove(leftover)
                        except OSError:
                            pass
                decky.logger.warning(
                    "download_yt_audio attempt %s/%s failed for %s (exit %s): %s",
                    attempt,
                    attempts,
                    id,
                    process.returncode,
                    last_error,
                )
                if attempt < attempts:
                    await asyncio.sleep(0.5 * attempt)

            summary = self._summarize_error(last_error, last_returncode)
            self.download_errors[id] = summary
            decky.logger.error(
                "download_yt_audio failed for %s after %s attempts: %s",
                id,
                attempts,
                summary,
            )
            return False

    async def download_url(self, url: str, id: str):
        async with aiohttp.ClientSession() as session:
            res = await session.get(url, ssl=self.ssl_context)
            res.raise_for_status()
            with open(f"{self.music_path}/{id}.webm", "wb") as file:
                async for chunk in res.content.iter_chunked(1024):
                    file.write(chunk)

    async def clear_downloads(self):
        for file in glob.glob(f"{self.music_path}/*"):
            if os.path.isfile(file):
                os.remove(file)

    async def export_cache(self, cache: dict):
        os.makedirs(self.cache_path, exist_ok=True)
        filename = f"backup-{datetime.datetime.now().strftime('%Y-%m-%d %H:%M')}.json"
        with open(f"{self.cache_path}/{filename}", "w") as file:
            json.dump(cache, file)

    async def list_cache_backups(self):
        return [
            file.split("/")[-1].rsplit(".", 1)[0]
            for file in glob.glob(f"{self.cache_path}/*")
        ]

    async def import_cache(self, name: str):
        with open(f"{self.cache_path}/{name}.json", "r") as file:
            return json.load(file)

    async def clear_cache(self):
        for file in glob.glob(f"{self.cache_path}/*"):
            if os.path.isfile(file):
                os.remove(file)
