"""用 Impress 实际打开冻结课件并导出，核对四页正文及四组讲者备注。"""

import argparse
import hashlib
import json
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


SLIDE_TERMS = (
    ("岗位实操课", "普通 A 仓采购入库", "能核对实收、完成提交并说明库存何时增加。"),
    ("操作前先判断", "最多超收 5%", "暂缓确认并联系仓库主管", "入库单提交后进入待审核", "审核通过后，才会增加库存"),
    ("画面演示", "订单和到货信息"),
    ("判断练习", "订单 100 件，已收 60 件，本次到货 46 件", "什么状态下库存才增加？"),
)
NOTES = (
    "请学员先说说做过哪些相关操作，再沿着本课的示例和练习核对关键判断。",
    "请学员指出适用条件、操作后的状态和需要暂停的情形，再用自己的话说明原因。",
    "按画面指出入口、核对项和结果位置。请学员先找，再讲解。",
    "学员先判断，再请他说出负责异常处理的岗位并核对入库单状态。",
)
DRAW = "{urn:oasis:names:tc:opendocument:xmlns:drawing:1.0}"
PRESENTATION = "{urn:oasis:names:tc:opendocument:xmlns:presentation:1.0}"
OOXML_TEXT = "{http://schemas.openxmlformats.org/drawingml/2006/main}t"


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require_terms(text, terms):
    def compact(value):
        return re.sub(r"\s+", "", value)

    normalized = compact(text)
    for term in terms:
        if compact(term) not in normalized:
            raise ValueError(f"缺少预期文字：{term}")


def run(*args, check=True):
    return subprocess.run(args, text=True, encoding="utf-8", capture_output=True, timeout=45, check=check)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("deck", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("output", type=Path)
    parser.add_argument("--soffice", default="soffice")
    parser.add_argument("--pdftotext", default="pdftotext")
    args = parser.parse_args()
    deck, output = args.deck.resolve(), args.output.resolve()
    if sha256(deck) != args.sha256.lower():
        raise ValueError("PPTX 的 SHA-256 与冻结收据不符")

    with zipfile.ZipFile(deck) as source:
        if source.testzip() is not None:
            raise ValueError("原 PPTX 的 ZIP CRC 校验失败")
        for pattern in (r"ppt/slides/slide\d+\.xml", r"ppt/notesSlides/notesSlide\d+\.xml"):
            if sum(re.fullmatch(pattern, name) is not None for name in source.namelist()) != len(SLIDE_TERMS):
                raise ValueError("原 PPTX 的幻灯片或讲者备注数量不符")
        for page, (terms, note) in enumerate(zip(SLIDE_TERMS, NOTES, strict=True), 1):
            slide = ET.fromstring(source.read(f"ppt/slides/slide{page}.xml"))
            notes = ET.fromstring(source.read(f"ppt/notesSlides/notesSlide{page}.xml"))
            require_terms(" ".join(el.text or "" for el in slide.iter(OOXML_TEXT)), terms)
            require_terms(" ".join(el.text or "" for el in notes.iter(OOXML_TEXT)), (note,))

    output.mkdir()
    for target in ("pdf", "odp"):
        profile = (output / f"profile-{target}").as_uri()
        result = run(args.soffice, "--headless", f"-env:UserInstallation={profile}",
                     "--convert-to", target, "--outdir", output, deck, check=False)
        (output / f"{target}.log").write_text(result.stdout + result.stderr, encoding="utf-8")
        if result.returncode != 0 or not (output / f"{deck.stem}.{target}").is_file():
            raise ValueError(f"Impress 未导出 {target}，请检查本轮日志")

    pdf, odp = (output / f"{deck.stem}.{target}" for target in ("pdf", "odp"))
    pdf_text = run(args.pdftotext, "-layout", pdf, "-").stdout.rstrip("\f\n").split("\f")
    if len(pdf_text) != len(SLIDE_TERMS):
        raise ValueError(f"PDF 实际页数为 {len(pdf_text)}")
    for page, terms in zip(pdf_text, SLIDE_TERMS, strict=True):
        require_terms(page, terms)

    with zipfile.ZipFile(odp) as opened:
        pages = list(ET.fromstring(opened.read("content.xml")).iter(DRAW + "page"))
        for page, note in zip(pages, NOTES, strict=True):
            notes = page.find(PRESENTATION + "notes")
            if notes is None:
                raise ValueError("Impress 导出的页面缺少讲者备注")
            require_terms(" ".join(notes.itertext()), (note,))
    print(json.dumps({"pptx_sha256": sha256(deck), "pdf_sha256": sha256(pdf), "odp_sha256": sha256(odp),
                      "pdf_pages": len(pdf_text), "odp_notes_pages": len(pages)},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
