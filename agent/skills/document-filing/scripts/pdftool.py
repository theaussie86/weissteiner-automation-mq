"""PDF helper for hosts without poppler and Apple Vision (the Hermes container).

df prefers poppler + ocr.swift on macOS. On Linux it falls back to this script,
which only needs PyMuPDF - a self-contained wheel, so it installs into a venv on
the persistent volume and survives container rebuilds, unlike apt packages.

There is no OCR here. Scans are rendered to PNG instead, and the agent reads
them with its vision tool, which handles handwriting and layout better anyway.
"""
import sys

import pymupdf


def pages(path):
    with pymupdf.open(path) as doc:
        print(doc.page_count)


def text(path):
    with pymupdf.open(path) as doc:
        print("\n".join(page.get_text() for page in doc))


def render(path, prefix, *numbers):
    # 1-based page numbers, same as pdftoppm, so df can pass its page selection through.
    with pymupdf.open(path) as doc:
        for n in numbers:
            pix = doc[int(n) - 1].get_pixmap(dpi=150)
            out = f"{prefix}-{int(n):02d}.png"
            pix.save(out)
            print(out)


def split(path, first, last, out):
    with pymupdf.open(path) as src, pymupdf.open() as dst:
        if not (1 <= int(first) <= int(last) <= src.page_count):
            sys.exit(f"pdftool: Seiten {first}-{last} liegen ausserhalb von 1-{src.page_count}")
        dst.insert_pdf(src, from_page=int(first) - 1, to_page=int(last) - 1)
        dst.save(out)


if __name__ == "__main__":
    commands = {"pages": pages, "text": text, "render": render, "split": split}
    if len(sys.argv) < 3 or sys.argv[1] not in commands:
        sys.exit("usage: pdftool.py pages|text|render|split <pdf> ...")
    commands[sys.argv[1]](*sys.argv[2:])
