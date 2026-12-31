import type { LabelDocument } from "@chase-sets/postage-labels";
import { PDFDocument, degrees, type PDFEmbeddedPage, type PDFImage } from "pdf-lib";
import { wholeJpeg, wholePng } from "./label-image";

/** The label stock a package prints on: 4x6 for a parcel, a 7x3 envelope label for a letter. */
export type LabelSheetSize = "4x6" | "7x3";

export const labelSheetSizes: readonly LabelSheetSize[] = ["4x6", "7x3"];

export function labelSheetSize(mailpiece: "letter" | "parcel"): LabelSheetSize {
  return mailpiece === "letter" ? "7x3" : "4x6";
}

/**
 * The most one sheet holds: the source documents' bytes, read before it is made, and its pages. A
 * batch of a hundred labels is a few megabytes and a hundred pages.
 */
export const maxLabelSheetBytes = 32 * 1024 * 1024;
export const maxLabelSheetPages = 250;

/**
 * How many of a batch's packages, in package order, one sheet covers. A batch of more is printed as
 * several sheets of each size and mode, one per hundred packages, so every sheet stays within the
 * limits above and names the same packages each time it is printed, however many are bought since.
 */
export const labelSheetPartPackages = 100;

/** Each size's page in points, as it feeds the printer: 4x6 portrait, 7x3 landscape. */
const pagePoints: Record<LabelSheetSize, readonly [number, number]> = {
  "4x6": [288, 432],
  "7x3": [504, 216],
};

/**
 * Places one label on one page of the sheet's exact size: turned a quarter when its orientation
 * differs from the page's, scaled to fit without distortion and centred.
 */
function place(
  sheet: PDFDocument,
  size: LabelSheetSize,
  source: Readonly<{ page: PDFEmbeddedPage } | { image: PDFImage }>,
  width: number,
  height: number,
) {
  const [pageWidth, pageHeight] = pagePoints[size];
  const page = sheet.addPage([pageWidth, pageHeight]);
  const turn = width !== height && width > height !== pageWidth > pageHeight;
  // The label's footprint on the page, before scaling.
  const [across, up] = turn ? [height, width] : [width, height];
  const scale = Math.min(pageWidth / across, pageHeight / up);
  const left = (pageWidth - across * scale) / 2;
  const bottom = (pageHeight - up * scale) / 2;
  // A quarter turn about the drawing origin puts the label to the origin's left, so the origin
  // moves right by the label's turned width.
  const at = {
    x: turn ? left + across * scale : left,
    y: bottom,
    width: width * scale,
    height: height * scale,
    ...(turn ? { rotate: degrees(90) } : {}),
  };
  if ("image" in source) page.drawImage(source.image, at);
  else page.drawPage(source.page, at);
}

/**
 * One PDF of the given labels in the order given, each page of the sheet's size. A label document
 * of several pages keeps every page. Throws when a document cannot be read, is a damaged
 * image or has no page to print, or when the sheet would pass `maxPages`: no label is skipped.
 */
export async function labelSheet(
  size: LabelSheetSize,
  documents: readonly LabelDocument[],
  maxPages = maxLabelSheetPages,
): Promise<Uint8Array> {
  const sheet = await PDFDocument.create();
  sheet.setTitle(`Labels ${size}`);
  sheet.setCreator("Chase Sets");
  let pageCount = 0;
  const count = (pages: number) => {
    if (pages < 1) throw new Error("A label document has no page to print.");
    pageCount += pages;
    if (pageCount > maxPages) throw new Error("The label sheet has too many pages.");
  };
  for (const document of documents) {
    if (document.contentType === "application/pdf") {
      const source = await PDFDocument.load(document.bytes);
      count(source.getPageCount());
      const pages = await sheet.embedPages(source.getPages());
      for (const embedded of pages) place(sheet, size, { page: embedded }, embedded.width, embedded.height);
    } else {
      const image =
        document.contentType === "image/png"
          ? await sheet.embedPng(wholePng(document.bytes))
          : await sheet.embedJpg(wholeJpeg(document.bytes));
      count(1);
      place(sheet, size, { image }, image.width, image.height);
    }
  }
  return sheet.save();
}
