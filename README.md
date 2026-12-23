# Free PDF editor

Change the text in a PDF, a scan or a photo of a page. It is free and has no account, watermark or file size limit.

Try it: https://free-pdf-editor-lemon.vercel.app

The whole editor runs in your browser. Your file is never uploaded, and the page's security policy blocks it from sending data to any other site.

## What it does

- Click a line to change it. New letters use the document's own font when that font contains them, and the closest bundled font when it doesn't. Longer text flows into the next lines of the paragraph.
- Add text anywhere, for example above a heading. It starts out in the style of the nearest line.
- Drag a line to move it, or change its font, size, colour, bold and italic.
- Open a JPG or PNG, or a scanned PDF, and read its text. You can then edit the lines like any others. The old ink is removed from the picture and the paper behind it is filled in.
- Fill in form fields.
- Edit English, other languages in Latin letters, and Nepali.

## How well it works

Tested on 23 December 2026. Each file was edited by a script that replaced, inserted and deleted text on a page, then checked that the new text was there, that nothing else on the page had changed, and that the saved file matched.

| Files | Edits | Passed |
|---|---|---|
| 80 everyday PDFs (papers, tax and government forms, posters, reports) | 217 | 99.1% |
| 519 PDFs from the [pdf.js](https://github.com/mozilla/pdf.js) test collection, many of them broken on purpose | 971 | 96.4% |

A 110 MB PDF opened, took an edit and saved.

Words read correctly from pictures:

| Pages | Clean scan | Uneven, tilted, blurred photo |
|---|---|---|
| English, 4 pages, 3,012 words | 99.7–100% | 98.6–99.7% |
| Nepali, 8 pages in 8 fonts, 1,336 words | 94.2% | 92.4% |

The Nepali text was kept apart while the reader was being built. On the same pages, version 1.0 read 76.9% and 65.6%. Most of the remaining errors are in two of the eight fonts (Hind and Poppins) and one handwriting-style font (Kalam).

The photos were made by distorting clean pages. Real phone photos can be better or worse. A page takes about 10 seconds to read on a recent laptop.

## What it can't do yet

- Nepali reading still gets about 2 letters in 100 wrong. Check the text after reading.
- Nepali PDFs made with old fonts such as Preeti store Latin letters behind the Nepali shapes, so the text shows up as Latin when you click it.
- Chinese, Japanese and Korean text can only be edited with letters the PDF's own font already contains.
- Right-to-left and vertical text can be moved or deleted but not rewritten.
- Text that was converted to drawn shapes is not text any more. Use "Read pictures" to add new text over it.
- Handwriting is not supported.
- If a line can't be changed safely, the editor says so and leaves it alone.

## Run it yourself

You need Node 22 or newer.

```
git clone https://github.com/aayushpoudel877-collab/free-pdf-editor
cd free-pdf-editor
node serve.mjs
```

Then open http://localhost:8080. There is no build step.

To run the tests:

```
npm ci
npm test
```

To try the editing check on your own folder of PDFs, which are only read:

```
node test/corpus.mjs path/to/folder
```

## How it is built

- `lib/engine.mjs` reads pages, lays out changed lines and writes them back
- `lib/strip.mjs` removes single letters from a page's drawing instructions
- `lib/scan.mjs` removes and moves ink in scans, and finds a matching font
- `lib/ocr.mjs` finds and reads lines in pictures, and detects the language and which way up the page is
- `lib/nepali.mjs` has three readers vote on each Nepali word
- `main.js` is the interface

PDF work is done by [MuPDF](https://mupdf.com), text recognition by [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) models on [ONNX Runtime](https://onnxruntime.ai), with [Tesseract](https://github.com/tesseract-ocr/tesseract) and its Nepali word list checking Nepali, and Nepali letter shaping by [HarfBuzz](https://harfbuzz.github.io). The models are used as published; none were trained for this project.

## Licence

AGPL-3.0, because MuPDF is. If you run a changed version on a public site, you must publish your changes too.

ONNX Runtime and HarfBuzz are MIT, the PaddleOCR models, Tesseract and its models and word list are Apache 2.0, and the fonts are under the SIL Open Font License. Each licence is in the folder next to its files.
