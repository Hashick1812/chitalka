"""Нейронные голоса Piper: читают без интернета, звучат живее голосов Windows.

Голоса не входят в программу (по 63 МБ): каждый скачивается один раз, когда его выбрали,
и дальше лежит в %APPDATA%\\Chitalka\\voices.
"""

from __future__ import annotations

import io
import threading
import urllib.request
import wave
from pathlib import Path
from typing import Any, Optional

from .store import data_dir

# Голоса из официального набора Piper (rhasspy/piper-voices), закреплённого на выпуске v1.0.0.
VOICES = {
    "irina": "Ирина",
    "denis": "Денис",
    "dmitri": "Дмитрий",
    "ruslan": "Руслан",
}
BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/ru/ru_RU/{name}/medium/ru_RU-{name}-medium.onnx"
SIZE_MB = 63


class Voices:
    def __init__(self, folder: Optional[Path] = None):
        self.folder = folder or data_dir() / "voices"
        self.lock = threading.Lock()
        self.synth_lock = threading.Lock()
        self.progress: dict[str, float] = {}  # имя → доля скачанного, пока идёт загрузка
        self.errors: dict[str, str] = {}
        self.loaded: dict[str, Any] = {}

    def model(self, name: str) -> Path:
        return self.folder / f"ru_RU-{name}-medium.onnx"

    def installed(self, name: str) -> bool:
        model = self.model(name)
        return model.exists() and Path(f"{model}.json").exists()

    def available(self) -> bool:
        try:
            import piper_tts  # noqa: F401
        except ImportError:
            return False
        return True

    def listing(self) -> list[dict]:
        if not self.available():
            return []
        return [
            {
                "id": f"piper:{name}",
                "name": title,
                "installed": self.installed(name),
                "progress": self.progress.get(name),
                "error": self.errors.get(name, ""),
                "size": SIZE_MB,
            }
            for name, title in VOICES.items()
        ]

    def download(self, name: str) -> None:
        """Скачивает голос в фоне; ход загрузки виден в listing()."""
        if name not in VOICES or self.installed(name):
            return
        with self.lock:
            if name in self.progress:
                return
            self.progress[name] = 0.0
            self.errors.pop(name, None)
        threading.Thread(target=self._download, args=(name,), daemon=True).start()

    def _download(self, name: str) -> None:
        url = BASE_URL.format(name=name)
        model = self.model(name)
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            self._fetch(f"{url}.json", Path(f"{model}.json"), None)
            self._fetch(url, model, name)
        except OSError as error:
            self.errors[name] = f"Не удалось скачать голос: {error}"
            for leftover in (model, Path(f"{model}.json")):
                leftover.unlink(missing_ok=True)
        finally:
            self.progress.pop(name, None)

    def _fetch(self, url: str, target: Path, name: Optional[str]) -> None:
        part = target.with_name(target.name + ".part")
        request = urllib.request.Request(url, headers={"User-Agent": "Chitalka"})
        with urllib.request.urlopen(request, timeout=60) as response, open(part, "wb") as out:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            while True:
                chunk = response.read(1 << 16)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                if name and total:
                    self.progress[name] = done / total
        part.replace(target)

    def synthesize(self, name: str, text: str) -> bytes:
        """WAV с прочитанным текстом. Скорость меняет страница при проигрывании."""
        if name not in VOICES or not self.installed(name):
            raise FileNotFoundError(name)
        from piper_tts import PiperVoice, SynthesisConfig

        with self.synth_lock:
            voice = self.loaded.get(name)
            if voice is None:
                self.loaded.clear()  # держим в памяти один голос
                voice = PiperVoice.load(self.model(name))
                self.loaded[name] = voice
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as wav:
                voice.synthesize_wav(text, wav, syn_config=SynthesisConfig(sentence_silence=0.25))
        return buffer.getvalue()
