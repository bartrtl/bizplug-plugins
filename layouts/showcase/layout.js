// Showcase: the Grand Hotel page for any business (layouts/hotel is the same design, named for hotels). The banner
// as a tall opening picture, the name in a serif under a fine rule,
// the Start here option as a wide photo, every other option as a framed picture (option.image, plug-in 0.85.0; its
// icon on the card's colours when there is none), and the business's footer (ctx.footer: picture, line, links)
// closing the page, drawn here in place of the card's own (ownFooter).
function render(ctx) {
  const h = ctx.h;
  const b = ctx.business;
  const opts = ctx.options;
  if (!opts.length) return "";
  const first = opts.filter((o) => o.start)[0] || opts[0];
  const rest = opts.filter((o) => o !== first);

  const pic = (o) => (o.image ? '<img src="' + h(o.image) + '" alt="" loading="lazy">' : '<span class="lay-showcase-art" aria-hidden="true">' + o.icon + "</span>");
  const rule = '<span class="lay-showcase-rule" aria-hidden="true"><i></i><u></u><i></i></span>';

  const opening = b.banner
    ? '<div class="lay-showcase-open"><img src="' + h(b.banner) + '" alt=""></div>'
    : '<div class="lay-showcase-open lay-showcase-plain" aria-hidden="true"><span>' + h(b.initials) + "</span></div>";
  const crest = b.logo
    ? '<span class="lay-showcase-crest"><img src="' + h(b.logo) + '" alt=""></span>'
    : '<span class="lay-showcase-crest lay-showcase-mono">' + h(b.initials) + "</span>";
  const name =
    '<div class="lay-showcase-name">' + crest + "<h1>" + h(b.name) + "</h1>" + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + rule + "</div>";

  const lead =
    '<button class="lay-showcase-lead" data-open="' + first.index + '"><span class="lay-showcase-ph">' + pic(first) +
    '<span class="lay-showcase-over"><em>Start here</em><b>' + h(first.title) + "</b>" + (first.description ? "<small>" + h(first.description) + "</small>" : "") + "</span></span></button>";

  const frame = (o) =>
    '<button class="lay-showcase-f" data-open="' + o.index + '"><span class="lay-showcase-ph">' + pic(o) + "</span>" +
    "<b>" + h(o.title) + "</b>" + (o.description ? "<small>" + h(o.description) + "</small>" : "") + "</button>";

  const f = ctx.footer;
  const close = f
    ? '<div class="lay-showcase-close">' + (f.image ? '<img src="' + h(f.image) + '" alt="">' : rule) +
      (f.text ? "<p>" + h(f.text) + "</p>" : "") +
      (f.links.length ? '<div class="lay-showcase-links">' + f.links.map((l) => '<button data-href="' + h(l.url) + '">' + h(l.label) + "</button>").join("") + "</div>" : "") + "</div>"
    : "";

  return opening + name + lead + (rest.length ? '<div class="lay-showcase-grid">' + rest.map(frame).join("") + "</div>" : "") + close;
}
