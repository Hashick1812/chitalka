"""Книга → страница для чтения. Разбор форматов общий с Книговёртом."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

from knigovert.formats import epub, fb2, plain, word
from knigovert.formats.markup import read_html, read_markdown
from knigovert.formats.markup import blocks_to_html, esc
from knigovert.model import Book, ConversionError, book_title, prepare_for_write

BOOK_SUFFIX_RE = re.compile(r"\.(fb2\.zip|fb2|zip|epub|txt|docx|html?|md|markdown)$", re.IGNORECASE)

READERS = {
    ".fb2": fb2.read,
    ".zip": fb2.read,  # «книга.fb2.zip» и просто архив с FB2 внутри
    ".epub": epub.read,
    ".txt": plain.read,
    ".docx": word.read,
    ".html": read_html,
    ".htm": read_html,
    ".md": read_markdown,
    ".markdown": read_markdown,
}
UNSUPPORTED = {
    ".pdf": "PDF Читалка пока не открывает. Его можно перевести в FB2 или EPUB в Книговёрте.",
    ".doc": "Старый формат .doc не поддерживается: сохраните файл в Word как .docx.",
    ".rtf": "Формат RTF не поддерживается: сохраните файл в Word как .docx.",
    ".mobi": "Формат MOBI не поддерживается.",
    ".djvu": "Формат DjVu не поддерживается.",
}


def is_book_file(name: str) -> bool:
    """Книги, которые слежение открывает сразу после скачивания."""
    lower = name.lower()
    return lower.endswith((".fb2", ".fb2.zip", ".epub"))


def can_open(name: str) -> bool:
    return Path(name).suffix.lower() in READERS


@dataclass
class Rendered:
    title: str
    authors: str
    html: str
    toc: list[dict] = field(default_factory=list)
    blocks: int = 0
    book: Book | None = None


def load(path: Path) -> Rendered:
    """Читает книгу и собирает страницу. Ошибки — knigovert.model.ConversionError."""
    suffix = path.suffix.lower()
    if suffix in UNSUPPORTED:
        raise ConversionError(UNSUPPORTED[suffix])
    reader = READERS.get(suffix)
    if reader is None:
        raise ConversionError("Читалка открывает FB2, EPUB, TXT, DOCX, HTML и Markdown.")
    return render(reader(path))


def render(source: Book) -> Rendered:
    book = prepare_for_write(source)
    image_src = lambda image_id: f"/img/{image_id}"
    note_href = lambda label: f"#note{label}"
    title = book_title(book)
    authors = ", ".join(book.meta.authors)

    parts: list[str] = ['<header class="book-head">']
    if book.meta.cover_id:
        parts.append(f'<p class="cover"><img src="{image_src(book.meta.cover_id)}" alt=""/></p>')
    parts.append(f'<h1 class="book-title">{esc(title)}</h1>')
    if authors:
        parts.append(f'<p class="book-author">{esc(authors)}</p>')
    parts.append("</header>")

    toc: list[dict] = []
    counter = 0
    for index, chapter in enumerate(book.chapters):
        parts.append(f'<section class="chapter" id="ch{index}">')
        if chapter.title:
            level = min(chapter.level + 1, 6)
            parts.append(f'<h{level} class="chapter-title">{esc(chapter.title)}</h{level}>')
            toc.append({"id": f"ch{index}", "title": chapter.title, "level": chapter.level})
        lines = blocks_to_html(chapter.blocks, book, image_src, note_href, numbered_from=counter)
        counter += len(chapter.blocks)
        parts.extend(lines)
        parts.append("</section>")

    if book.notes:
        parts.append('<section class="notes" id="notes"><h2 class="chapter-title">Примечания</h2>')
        for note in book.notes.values():
            inner = "".join(blocks_to_html(note.blocks, book, image_src, note_href))
            parts.append(
                f'<aside class="note" id="note{esc(note.label)}"><span class="note-label">{esc(note.label)}</span>'
                f"{inner}</aside>"
            )
        parts.append("</section>")
        toc.append({"id": "notes", "title": "Примечания", "level": 1})

    return Rendered(title=title, authors=authors, html="\n".join(parts), toc=toc, blocks=counter, book=book)


def display_name(path: Path) -> str:
    return BOOK_SUFFIX_RE.sub("", path.name)
