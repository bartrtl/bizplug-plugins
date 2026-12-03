// Grand Hotel: a hotel's front page. The banner as a tall opening picture, the name in a serif under a fine rule,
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

  const pic = (o) => (o.image ? '<img src="' + h(o.image) + '" alt="" loading="lazy">' : '<span class="lay-hotel-art" aria-hidden="true">' + o.icon + "</span>");
  const rule = '<span class="lay-hotel-rule" aria-hidden="true"><i></i><u></u><i></i></span>';

  const opening = b.banner
    ? '<div class="lay-hotel-open"><img src="' + h(b.banner) + '" alt=""></div>'
    : '<div class="lay-hotel-open lay-hotel-plain" aria-hidden="true"><span>' + h(b.initials) + "</span></div>";
  const crest = b.logo
    ? '<span class="lay-hotel-crest"><img src="' + h(b.logo) + '" alt=""></span>'
    : '<span class="lay-hotel-crest lay-hotel-mono">' + h(b.initials) + "</span>";
  const name =
    '<div class="lay-hotel-name">' + crest + "<h1>" + h(b.name) + "</h1>" + (b.subtitle ? "<p>" + h(b.subtitle) + "</p>" : "") + rule + "</div>";

  const lead =
    '<button class="lay-hotel-lead" data-open="' + first.index + '"><span class="lay-hotel-ph">' + pic(first) +
    '<span class="lay-hotel-over"><em>Start here</em><b>' + h(first.title) + "</b>" + (first.description ? "<small>" + h(first.description) + "</small>" : "") + "</span></span></button>";

  const frame = (o) =>
    '<button class="lay-hotel-f" data-open="' + o.index + '"><span class="lay-hotel-ph">' + pic(o) + "</span>" +
    "<b>" + h(o.title) + "</b>" + (o.description ? "<small>" + h(o.description) + "</small>" : "") + "</button>";

  const f = ctx.footer;
  const close = f
    ? '<div class="lay-hotel-close">' + (f.image ? '<img src="' + h(f.image) + '" alt="">' : rule) +
      (f.text ? "<p>" + h(f.text) + "</p>" : "") +
      (f.links.length ? '<div class="lay-hotel-links">' + f.links.map((l) => '<button data-href="' + h(l.url) + '">' + h(l.label) + "</button>").join("") + "</div>" : "") + "</div>"
    : "";

  return opening + name + lead + (rest.length ? '<div class="lay-hotel-grid">' + rest.map(frame).join("") + "</div>" : "") + close;
}
