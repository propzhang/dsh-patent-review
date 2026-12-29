#!/usr/bin/env python3
"""Generate DOCX/PDF test fixtures from the plain-text fixture.

Run with a Python that has python-docx + pypdf, e.g. the DSH runtime Python:
  python scripts/make-fixtures.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FIX = os.path.join(ROOT, "test", "fixtures")
TXT = os.path.join(FIX, "CN115832199B.txt")


def make_docx():
    from docx import Document

    text = open(TXT, encoding="utf-8").read().strip("\n")
    doc = Document()
    for line in text.split("\n"):
        doc.add_paragraph(line)
    out = os.path.join(FIX, "CN115832199B.docx")
    doc.save(out)
    print("wrote", out)


def make_pdf():
    """Minimal ASCII PDF (Helvetica) exercising the pypdf extraction path."""
    lines = [
        "Publication Number: CN115832199B",
        "Application Number: CN202211234567.8",
        "Filing Date: 2022-11-25",
        "Priority Date: 2021-11-25",
        "Publication Date: 2023-01-10",
        "Applicant: Example New Energy Co., Ltd.",
        "Inventor: Zhang San; Li Si",
        "IPC: H01M4/62; H01M10/054",
        "Title: Positive electrode sheet for sodium ion battery",
        "Abstract",
        "The invention discloses a positive electrode sheet for a sodium ion battery, a preparation method and a sodium ion battery.",
        "Claims",
        "1. A positive electrode sheet for a sodium ion battery, comprising a current collector and an active material layer disposed on at least one side of the current collector; the active material layer comprises a sodium ion battery positive electrode active material, a conductive agent and a binder; the average particle size of the sodium ion battery positive electrode active material is 2 to 8 micrometers; and the single-side thickness of the active material layer is 40 to 90 micrometers.",
        "2. The positive electrode sheet according to claim 1, wherein the conductive agent comprises conductive carbon black.",
        "Description",
        "[0001] The present invention relates to the field of batteries.",
        "[0002] The positive electrode sheet comprises a current collector and an active material layer.",
    ]
    # PDF text content (ASCII only; escape parentheses/backslashes)
    def esc(s):
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    content_parts = ["BT", "/F1 9 Tf", "50 780 Td", "14 TL"]
    for i, line in enumerate(lines):
        if i == 0:
            content_parts.append("(" + esc(line) + ") Tj")
        else:
            content_parts.append("T* (" + esc(line) + ") Tj")
    content_parts.append("ET")
    content = "\n".join(content_parts).encode("latin-1")

    objs = []
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    objs.append(b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    objs.append(b"<< /Length " + str(len(content)).encode() + b" >>\nstream\n" + content + b"\nendstream")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for i, obj in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref_pos = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        out += f"{off:010d} 00000 n \n".encode()
    out += b"trailer\n<< /Size " + str(len(objs) + 1).encode() + b" /Root 1 0 R >>\nstartxref\n" + str(xref_pos).encode() + b"\n%%EOF\n"
    path = os.path.join(FIX, "sample-en.pdf")
    open(path, "wb").write(bytes(out))
    print("wrote", path)


if __name__ == "__main__":
    make_docx()
    make_pdf()
