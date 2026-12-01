// Sidebar: a dashboard-style menu. A left navigation (logo and name, then the options in sections that open and
// close), and the chosen option on the right. On a phone the navigation folds into a Menu button above the content.
// State (data-lay, kept by the card between draws): ui.sel = the chosen option's index (none: the Start here option);
// ui["shut-<section>"] = "1" while that section is closed (sections start open); ui.nav = "1" while the phone menu
// is open. Choosing an option closes the phone menu.
// On a computer the navigation is a rail: ui.rail = "1" folds it to icons only, and the toggle at its top opens it
// again. ui.fx ("open" or "shut") is set by the toggle alone and cleared by every other press here, so the slide
// plays once, on the toggle, and not each time the card is drawn again.
function render(ctx) {
  const h = ctx.h;
  const b = ctx.business;
  const ui = ctx.ui || {};
  const opts = ctx.options;
  if (!opts.length) return "";
  const start = opts.filter((o) => o.start)[0] || opts[0];

  // Sections, by what an option is for. A kind not listed here goes in More.
  const sections = [
    { id: "start", label: "Get started", kinds: ["lookup", "request", "status", "tickets", "myreg", "daypass", "plan", "trips", "mytrip", "tour"] },
    { id: "explore", label: "Explore", kinds: ["features", "pricing", "news", "agenda", "speakers", "exhibitors", "members", "committees", "explore", "area", "guides", "match", "house", "social", "directoffer"] },
    { id: "help", label: "Help and contact", kinds: ["question", "support", "contact", "enquiry", "survey", "form", "account", "report"] },
  ];
  const placed = [];
  const groups = sections.map((s) => {
    const items = opts.filter((o) => s.kinds.indexOf(o.kind) >= 0);
    items.forEach((o) => placed.push(o));
    return { id: s.id, label: s.label, items: items };
  });
  const rest = opts.filter((o) => placed.indexOf(o) < 0);
  if (rest.length) groups.push({ id: "more", label: "More", items: rest });
  // The Start here option leads its own section.
  groups.forEach((g) => {
    const i = g.items.indexOf(start);
    if (i > 0) { g.items.splice(i, 1); g.items.unshift(start); }
  });
  const shown = groups.filter((g) => g.items.length);

  const sel = opts.filter((o) => String(o.index) === String(ui.sel))[0] || start;
  const navOpen = ui.nav === "1";
  const rail = ui.rail === "1";
  const fx = ui.fx === "open" || ui.fx === "shut" ? ui.fx : "";

  const logo = b.logo
    ? '<span class="lay-sidebar-logo"><img src="' + h(b.logo) + '" alt=""></span>'
    : '<span class="lay-sidebar-logo lay-sidebar-mono">' + h(b.initials) + "</span>";
  const name = '<div class="lay-sidebar-nm"><b>' + h(b.name) + "</b>" + (b.subtitle ? "<span>" + h(b.subtitle) + "</span>" : "") + "</div>";
  const toggle = '<button class="lay-sidebar-tog" aria-label="' + (rail ? "Open the menu" : "Fold the menu to icons") + '" aria-expanded="' + (rail ? "false" : "true") + '" data-lay="' + (rail ? "rail:;fx:open" : "rail:1;fx:shut") + '">' + ctx.icon("chev") + "</button>";
  const brand = '<div class="lay-sidebar-brand">' + logo + name + "</div>";
  const sideBrand = '<div class="lay-sidebar-brand">' + logo + name + toggle + "</div>";

  const item = (o) =>
    '<button class="lay-sidebar-item' + (o === sel ? " lay-sidebar-on" : "") + '"' + (o === sel ? ' aria-current="page"' : "") +
    ' title="' + h(o.title) + '" data-lay="sel:' + o.index + ';nav:;fx:">' + '<span class="lay-sidebar-ic">' + o.icon + "</span><span class=\"lay-sidebar-lb\">" + h(o.short) + "</span>" +
    (o === start ? '<span class="lay-sidebar-dot" aria-label="Start here"></span>' : "") + "</button>";
  const group = (g) => {
    const shut = !rail && ui["shut-" + g.id] === "1";
    return '<div class="lay-sidebar-grp' + (shut ? "" : " lay-sidebar-open") + '">' +
      '<button class="lay-sidebar-gh" aria-expanded="' + (shut ? "false" : "true") + '" data-lay="shut-' + g.id + ":" + (shut ? "" : "1") + ';fx:">' +
      "<span>" + h(g.label) + '</span><span class="lay-sidebar-count">' + g.items.length + '</span><span class="lay-sidebar-chev">' + ctx.icon("chev") + "</span></button>" +
      (shut ? "" : '<div class="lay-sidebar-items">' + g.items.map(item).join("") + "</div>") + "</div>";
  };
  const links = ctx.actions.length
    ? '<div class="lay-sidebar-links">' + ctx.actions.slice(0, 3).map((a) => '<button class="lay-sidebar-link" title="' + h(a.label) + '" data-href="' + h(a.href) + '">' + ctx.icon(a.key === "whatsapp" ? "whatsapp" : "arrow") + "<span>" + h(a.label) + "</span></button>").join("") + "</div>"
    : "";
  const nav = '<nav class="lay-sidebar-nav' + (navOpen ? " lay-sidebar-navon" : "") + '" aria-label="Menu">' + shown.map(group).join("") + links + "</nav>";

  // The phone bar: the business and a Menu button that opens the navigation over the content.
  const bar = '<div class="lay-sidebar-bar">' + brand + '<button class="lay-sidebar-burger" aria-expanded="' + (navOpen ? "true" : "false") + '" data-lay="nav:' + (navOpen ? "" : "1") + ';fx:">' +
    ctx.icon(navOpen ? "close" : "list") + "<span>" + (navOpen ? "Close" : "Menu") + "</span></button></div>";

  const mine = shown.filter((g) => g.items.indexOf(sel) >= 0)[0];
  const also = mine ? mine.items.filter((o) => o !== sel).slice(0, 4) : [];
  const row = (o) => '<button class="lay-sidebar-row" data-lay="sel:' + o.index + ';fx:"><span class="lay-sidebar-ic">' + o.icon + '</span><span class="lay-sidebar-rt"><b>' + h(o.title) + "</b><small>" + h(o.description) + "</small></span>" + ctx.icon("chev") + "</button>";
  const main =
    '<main class="lay-sidebar-main">' +
    '<div class="lay-sidebar-crumb">' + (mine ? h(mine.label) : "") + '<span aria-hidden="true">/</span><b>' + h(sel.short) + "</b></div>" +
    '<div class="lay-sidebar-hero"><span class="lay-sidebar-big">' + sel.icon + "</span><div>" + (sel === start ? '<span class="lay-sidebar-tag">Start here</span>' : "") +
    "<h2>" + h(sel.title) + "</h2><p>" + h(sel.description) + "</p></div></div>" +
    '<button class="lay-sidebar-cta" data-open="' + sel.index + '">Open ' + h(sel.short) + ctx.icon("arrow") + "</button>" +
    (sel.example ? '<div class="lay-sidebar-sec"><h3>Try asking</h3><button class="lay-sidebar-q" data-ask="' + h(sel.example) + '">' + ctx.icon("spark") + "<span>" + h(sel.example) + "</span></button></div>" : "") +
    (also.length ? '<div class="lay-sidebar-sec"><h3>Also in ' + h(mine.label) + '</h3><div class="lay-sidebar-rows">' + also.map(row).join("") + "</div></div>" : "") +
    "</main>";

  const shell = "lay-sidebar-shell" + (navOpen ? " lay-sidebar-menuon" : "") + (rail ? " lay-sidebar-rail" : "") + (fx ? " lay-sidebar-fx-" + fx : "");
  return bar + '<div class="' + shell + '"><aside class="lay-sidebar-side">' + sideBrand + nav + "</aside>" + main + "</div>";
}
