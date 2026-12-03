// Pictures: every menu option is a photo tile. The picture is the one the business gave that option on the Look tab
// (option.image, plug-in 0.85.0); an option without one shows its icon on the card's colours. The Start here option
// runs across the full width. The banner, when there is one, is shown whole above the name: it may carry its own text.
function render(ctx) {
  const h = ctx.h;
  const b = ctx.business;
  const opts = ctx.options;
  if (!opts.length) return "";

  const logo = b.logo
    ? '<span class="lay-gallery-logo"><img src="' + h(b.logo) + '" alt=""></span>'
    : '<span class="lay-gallery-logo lay-gallery-mono">' + h(b.initials) + "</span>";
  const banner = b.banner ? '<img class="lay-gallery-bn" src="' + h(b.banner) + '" alt="">' : "";
  const head =
    banner + '<div class="lay-gallery-id">' + logo + '<div class="lay-gallery-nm"><b>' + h(b.name) + "</b>" + (b.subtitle ? "<span>" + h(b.subtitle) + "</span>" : "") + "</div></div>";

  const tile = (o) =>
    '<button class="lay-gallery-t' + (o.start ? " lay-gallery-first" : "") + '" data-open="' + o.index + '">' +
    '<span class="lay-gallery-ph">' +
    (o.image ? '<img src="' + h(o.image) + '" alt="" loading="lazy">' : '<span class="lay-gallery-art" aria-hidden="true">' + o.icon + "</span>") +
    '<span class="lay-gallery-cap">' + (o.start ? "<em>Start here</em>" : "") + "<b>" + h(o.title) + "</b></span>" +
    "</span>" +
    (o.description ? "<small>" + h(o.description) + "</small>" : "") +
    "</button>";

  return head + '<div class="lay-gallery-grid">' + opts.map(tile).join("") + "</div>";
}
