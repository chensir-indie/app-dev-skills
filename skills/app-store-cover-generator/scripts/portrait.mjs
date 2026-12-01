// This function runs in Chromium against the same DOM and viewport as the PNG.
export function measurePortrait({ locale, capture, requireCapture }) {
  const cover = document.querySelector("#cover");
  const rect = cover.getBoundingClientRect();
  const caption = cover.querySelector("[data-phone-caption]");
  const frame = cover.querySelector("[data-phone-frame]");
  const screen = frame?.querySelector("[data-phone-screen]");
  const issues = [];
  const issue = (reason) => issues.push({ reason });
  const script = new Intl.Locale(locale).maximize().script;
  const maxLines = ["Hans", "Hant", "Jpan", "Kore"].includes(script) ? 1 : 2;
  const headline = cover.querySelector("#headline [data-text]");
  const lineCenters = [];
  if (headline) {
    const walker = document.createTreeWalker(headline, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const tolerance = parseFloat(getComputedStyle(headline).fontSize) * 0.5;
    while (walker.nextNode()) {
      range.selectNodeContents(walker.currentNode);
      for (const r of range.getClientRects()) {
        if (!r.width || !r.height) continue;
        const center = r.top + r.height / 2;
        if (!lineCenters.some((y) => Math.abs(y - center) < tolerance)) lineCenters.push(center);
      }
    }
  }
  const lines = Math.max(lineCenters.length, headline?.innerText.trim().split(/\r?\n/).length ?? 0);
  const titleSize = headline ? parseFloat(getComputedStyle(headline).fontSize) / rect.width : 0;
  if (!lines || lines > maxLines) issue("portrait-headline-lines");
  if (titleSize < .065 || titleSize > .11) issue("portrait-headline-size");

  // Inspect all painted layers outside the device, including pseudo-elements.
  const gradientLayers = [];
  for (const node of [cover, ...cover.querySelectorAll("*")]) {
    if (frame?.contains(node) || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    if (node.matches("img,svg,canvas,video,object,iframe")) issue("portrait-art-outside-frame");
    for (const pseudo of [null, "::before", "::after"]) {
      const style = getComputedStyle(node, pseudo);
      if (pseudo && ["none", "normal"].includes(style.content)) continue;
      if (/(linear|radial)-gradient\(/i.test(style.backgroundImage)) {
        const b = node.getBoundingClientRect();
        if (b.width >= rect.width*.98 && b.height >= rect.height*.98)
          gradientLayers.push([style.backgroundImage, style.backgroundPosition, style.backgroundSize]);
      }
      if (/url\(|image-set\(|repeating-|conic-gradient|cross-fade\(|paint\(/i.test(style.backgroundImage + " " + style.content))
        issue("portrait-background-art");
    }
  }
  if (!gradientLayers.length) issue("missing-portrait-gradient");
  if (requireCapture && !capture) issue("missing-localized-phone-capture");
  const measurements = { lines, maxLines, titleSize, gradientLayers };
  if (!caption || !frame || !screen) {
    issue("missing-portrait-caption-frame-or-screen");
  } else {
    const h = caption.getBoundingClientRect(), f = frame.getBoundingClientRect(), s = screen.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const border = ["Top","Right","Bottom","Left"].map(side => parseFloat(style["border" + side + "Width"]) / rect.width);
    const radius = parseFloat(style.borderTopLeftRadius) / rect.width;
    const visibleHeight = (r) => Math.max(0, Math.min(rect.bottom, r.bottom) - Math.max(rect.top, r.top)) / rect.height;
    Object.assign(measurements, {
      captionTop: (h.top-rect.top)/rect.height, captionHeight: h.height/rect.height,
      frameTop: (f.top-rect.top)/rect.height, frameHeight: visibleHeight(f),
      screenHeight: visibleHeight(s), frameWidth: f.width/rect.width, radius, border
    });
    const {captionTop, captionHeight, frameTop, frameHeight, screenHeight, frameWidth} = measurements;
    if (!caption.contains(headline) || captionTop < .04 || captionTop > .07 || captionHeight < .135 || captionHeight > .165)
      issue("portrait-caption-geometry");
    if (frameTop < .209 || frameTop > .231 || frameHeight < .739 || frameHeight > .781 ||
        frameWidth < .58 || frameWidth > .91 || f.bottom > rect.bottom + 1 ||
        Math.abs((f.left + f.right - rect.left - rect.right) / rect.width) > .025)
      issue("portrait-frame-geometry");
    if (h.bottom > f.top || f.top-h.bottom > rect.height*.04) issue("portrait-caption-frame-gap");
    if (border.some(v => v < .003 || v > .012) || radius < .035 || radius > .085 ||
        style.borderTopColor === "rgba(0, 0, 0, 0)" || !["hidden","clip"].includes(style.overflow))
      issue("portrait-frame-edge");
    if (screenHeight < .725 || !screen.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
        s.left < f.left-1 || s.right > f.right+1 || s.top < f.top-1 || s.bottom > f.bottom+1)
      issue("portrait-screen-geometry");
    if (capture) {
      const img = screen.matches("img") ? screen : screen.querySelector("[data-capture]");
      const b = img?.getBoundingClientRect();
      if (!img?.naturalWidth || new URL(img.currentSrc).href !== new URL(capture, document.baseURI).href ||
          !img.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
          Math.abs(b.width/s.width-1) > .02 || Math.abs(b.height/s.height-1) > .02 ||
          Math.abs((b.width/b.height)/(img.naturalWidth/img.naturalHeight)-1) > .035)
        issue("portrait-capture-fit");
    }
  }
  return { measurements, issues: [...new Map(issues.map(i => [i.reason, i])).values()] };
}

// Hue can change freely. Limit the luminance range in the visible background
// and measure chroma separately so a colorful gradient can pass.
export function backgroundColors(png) {
  const samples = [];
  const light = v => (v /= 255) <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
  for (const x of [.015, .5, .985]) {
    for (const y of [.012, .09, .25, .5, .75, .965]) {
      if (x === .5 && y !== .012) continue;
      const offset = 4 * (Math.floor(y * png.height) * png.width + Math.floor(x * png.width));
      samples.push([...png.data.subarray(offset, offset+3)]);
    }
  }
  const span = values => Math.max(...values)-Math.min(...values);
  const luminances = samples.map(([r,g,b]) => .2126*light(r)+.7152*light(g)+.0722*light(b));
  return {
    channelSpan: Math.max(...[0,1,2].map(i => span(samples.map(rgb => rgb[i])))),
    chroma: Math.max(...samples.map(span)),
    luminanceSpan: span(luminances),
  };
}
export function gradientPasses(metrics) {
  return metrics.channelSpan >= 16 && metrics.chroma >= 32 && metrics.luminanceSpan <= .42;
}
