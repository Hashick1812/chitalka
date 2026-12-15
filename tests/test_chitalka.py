import json
import urllib.request
import zipfile

import pytest

from chitalka.render import is_book_file, load
from chitalka.server import Reader, start_server
from chitalka.store import Store
from chitalka.watch import Watcher
from conftest import TITLE, sample_book
from knigovert.formats import fb2


@pytest.fixture
def book_file(tmp_path):
    path = tmp_path / "книга.fb2"
    fb2.write(sample_book(), path)
    return path


def test_book_file_names():
    assert is_book_file("Злодей.47.fb2")
    assert is_book_file("Том 38.FB2.ZIP")
    assert not is_book_file("Том 38.fb2.crdownload")
    assert not is_book_file("photos.zip")


def test_render_has_numbered_blocks_toc_and_notes(book_file):
    rendered = load(book_file)
    assert rendered.title == TITLE
    assert rendered.blocks > 0
    assert f'data-block="{rendered.blocks - 1}"' in rendered.html
    assert any(item["title"].startswith("Глава 1") for item in rendered.toc)
    assert 'class="noteref"' in rendered.html and 'id="note1"' in rendered.html
    assert "/img/" in rendered.html and "data:" not in rendered.html


def test_render_reads_zipped_book(tmp_path, book_file):
    archive = tmp_path / "книга.fb2.zip"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.write(book_file, book_file.name)
    assert load(archive).title == TITLE


def test_store_remembers_position_and_settings(tmp_path, book_file):
    store = Store(tmp_path / "state")
    store.opened("k", book_file, TITLE, "")
    store.position("k", 42, 37.5)
    store.update_settings({"theme": "dark", "unknown": 1})
    again = Store(tmp_path / "state")
    assert again.book("k")["block"] == 42
    assert again.settings()["theme"] == "dark"
    assert "unknown" not in again.settings()
    assert again.recent()[0]["title"] == TITLE


def test_watcher_opens_only_finished_new_books(tmp_path):
    (tmp_path / "старая.fb2").write_bytes(b"old")
    opened = []
    watcher = Watcher(tmp_path, opened.append)
    (tmp_path / "новая.fb2.crdownload").write_bytes(b"part")
    new = tmp_path / "новая.fb2"
    new.write_bytes(b"x" * 10)
    assert watcher.tick() == []  # первый раз увидели: ждём, не растёт ли
    new.write_bytes(b"x" * 20)
    assert watcher.tick() == []  # ещё дописывается
    assert watcher.tick() == [new]
    assert watcher.tick() == []  # повторно не открываем
    assert opened == [new]


def _call(port, path, body=None, host=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data)
    if host:
        request.add_header("Host", host)
    with urllib.request.urlopen(request, timeout=10) as response:
        return response.read()


def test_server_serves_book_and_saves_position(tmp_path, book_file):
    reader = Reader(Store(tmp_path / "state"))
    assert reader.open(book_file)
    server, port = start_server(reader)
    try:
        state = json.loads(_call(port, "/api/state"))
        assert state["book"]["title"] == TITLE
        assert b"data-block" in _call(port, "/api/book")
        assert b"reader.js" in _call(port, "/")
        assert _call(port, "/fonts/serif.ttf")[:4] in (b"\x00\x01\x00\x00", b"true", b"OTTO")
        image_id = next(iter(reader.current.book.images))
        assert len(_call(port, f"/img/{image_id}")) > 0
        _call(port, "/api/pos", {"key": state["book"]["key"], "block": 7, "percent": 12})
        assert json.loads(_call(port, "/api/state"))["book"]["block"] == 7
        with pytest.raises(urllib.error.HTTPError):
            _call(port, "/api/state", host="evil.example")
    finally:
        server.shutdown()


def test_reader_reports_bad_file(tmp_path):
    bad = tmp_path / "битая.fb2"
    bad.write_bytes(b"not a book")
    reader = Reader(Store(tmp_path / "state"))
    assert not reader.open(bad)
    assert reader.state()["error"]
    assert reader.state()["error"] == ""  # показываем один раз


@pytest.mark.parametrize(
    "suffix, writer",
    [
        (".epub", "epub.write"),
        (".txt", "plain.write"),
        (".docx", "word.write"),
        (".html", "markup.write_html"),
        (".md", "markup.write_markdown"),
    ],
)
def test_render_opens_other_formats(tmp_path, suffix, writer):
    from knigovert.formats import epub, markup, plain, word  # noqa: F401

    module, name = writer.split(".")
    path = tmp_path / f"книга{suffix}"
    getattr(locals()[module], name)(sample_book(), path)
    rendered = load(path)
    assert rendered.blocks > 0
    assert "Глава 1" in rendered.html


def test_render_explains_pdf(tmp_path):
    from knigovert.model import ConversionError

    pdf = tmp_path / "скан.pdf"
    pdf.write_bytes(b"%PDF-1.4")
    with pytest.raises(ConversionError, match="PDF"):
        load(pdf)


def test_watcher_opens_epub_but_not_txt():
    assert is_book_file("Роман.epub")
    assert not is_book_file("заметки.txt")


def test_voices_list_and_refuse_missing(tmp_path):
    from chitalka.voices import VOICES, Voices

    voices = Voices(tmp_path / "voices")
    listing = voices.listing()
    assert [item["id"] for item in listing] == [f"piper:{name}" for name in VOICES]
    assert not any(item["installed"] for item in listing)
    with pytest.raises(FileNotFoundError):
        voices.synthesize("irina", "Привет")
    with pytest.raises(FileNotFoundError):
        voices.synthesize("../../secret", "Привет")


def test_voice_download_failure_is_reported(tmp_path, monkeypatch):
    import chitalka.voices as module

    monkeypatch.setattr(module, "BASE_URL", "http://127.0.0.1:9/{name}.onnx")  # закрытый порт
    voices = module.Voices(tmp_path / "voices")
    voices.download("denis")
    for _ in range(100):
        if "denis" not in voices.progress:
            break
        import time
        time.sleep(0.05)
    item = next(item for item in voices.listing() if item["id"] == "piper:denis")
    assert not item["installed"] and item["error"]
    assert not list((tmp_path / "voices").glob("*.onnx*"))


def test_server_tts_routes(tmp_path):
    from chitalka.voices import Voices

    reader = Reader(Store(tmp_path / "state"))
    reader.voices = Voices(tmp_path / "voices")  # не трогаем голоса, скачанные на этом компьютере
    server, port = start_server(reader)
    try:
        assert len(json.loads(_call(port, "/api/voices"))) == 4
        with pytest.raises(urllib.error.HTTPError) as error:
            _call(port, "/api/tts", {"name": "irina", "text": "Привет"})
        assert error.value.code == 404
        with pytest.raises(urllib.error.HTTPError) as error:
            _call(port, "/api/tts", {"name": "irina", "text": ""})
        assert error.value.code == 400
    finally:
        server.shutdown()
