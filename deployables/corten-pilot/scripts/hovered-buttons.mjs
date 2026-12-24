/**
 * The buttons in a region whose words drop below 4.5:1 while a pointer is over them. The fill is read
 * from the picture, so a tint, a gradient or a mixed color counts as it is drawn.
 */
export async function unreadableWhenHovered(page, region) {
  const findings = [];
  for (const button of await region.locator('button:enabled:visible:not([aria-hidden="true"])').all()) {
    const label = (await button.innerText()).trim().slice(0, 40);
    if (label === "") continue;
    await button.scrollIntoViewIfNeeded();
    await button.hover();
    await button.evaluate((el) => Promise.allSettled(el.getAnimations().map((change) => change.finished)));
    const picture = (await button.screenshot()).toString("base64");
    const ratio = await button.evaluate(async (el, png) => {
      const context = (width, height) => new OffscreenCanvas(width, height).getContext("2d");
      const bytes = Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const drawn = context(image.width, image.height);
      drawn.drawImage(image, 0, 0);
      const { data } = drawn.getImageData(0, 0, image.width, image.height);
      const counts = new Map();
      for (let at = 0; at < data.length; at += 4) {
        const color = data.slice(at, at + 3).join(" ");
        counts.set(color, (counts.get(color) ?? 0) + 1);
      }
      const [[fill]] = [...counts].sort(([, a], [, b]) => b - a);
      // A canvas answers in sRGB whatever color space the style names.
      const text = context(1, 1);
      text.fillStyle = getComputedStyle(el).color;
      text.fillRect(0, 0, 1, 1);
      const luminance = (channels) =>
        [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
          const v = channels[i];
          return sum + weight * (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
        }, 0);
      const pair = [luminance(fill.split(" ").map(Number)), luminance(text.getImageData(0, 0, 1, 1).data)];
      return (Math.max(...pair) + 0.05) / (Math.min(...pair) + 0.05);
    }, picture);
    if (!(ratio >= 4.5)) findings.push([label, Number(ratio.toFixed(2))]);
  }
  await page.mouse.move(0, 0);
  return findings;
}
