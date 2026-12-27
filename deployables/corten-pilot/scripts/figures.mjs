/**
 * Figures that stand alone in a face other than the one figures have: an amount at any size, and a count,
 * a share or a part of a whole that is set as large as a stat. One in a sentence or a control keeps its
 * words' face. Runs in the page, so it can use nothing from this file.
 */
function plain(scope) {
  const amount = /^[-+\u2212]?\$\d[\d,]*(?:\.\d+)?$/;
  const count = /^[-+\u2212]?\d[\d,]*(?:\.\d+)?%?(?:\s?\/\s?\d[\d,]*)?$/;
  const texts = document.createTreeWalker(document.querySelector(scope), NodeFilter.SHOW_TEXT);
  const found = [];
  while (texts.nextNode()) {
    const text = texts.currentNode.data.trim();
    const own = texts.currentNode.parentElement;
    const { fontFamily, fontSize } = getComputedStyle(own);
    if (!amount.test(text) && !(count.test(text) && parseFloat(fontSize) >= 19)) continue;
    let box = own;
    while (getComputedStyle(box).display === "inline") box = box.parentElement;
    if (box.textContent.trim() !== text || own.closest("a, button, label, option, summary") || !own.checkVisibility())
      continue;
    if (!/mono/i.test(fontFamily.split(",")[0])) found.push(`${text} in ${box.className || box.localName}`);
  }
  return found;
}

export const plainFigures = (page, scope = "main") => page.evaluate(plain, scope);
