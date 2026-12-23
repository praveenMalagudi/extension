// Change Flow webview. Draws one agent message's changes as a graph: the files
// it changed, what changed inside them, and the files that import or are
// imported by them. The extension posts { type: "render", model } (see
// ChangeFlowModel in src/changeFlowTypes.ts), { type: "progress" } while the
// dependency index is first built, and { type: "details" } with a file's diff.
// This script only ever builds DOM nodes with textContent, never HTML strings,
// because the model carries file names and source lines.
// @ts-check
(function () {
  "use strict";

  // @ts-ignore — provided by the webview host.
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));
  const SVG_NS = "http://www.w3.org/2000/svg";

  const NODE_W = 236;
  const GAP_X = 64;
  const GAP_Y = 16;
  const PAD = 32;
  const HEAD_H = 46;
  const ROW_H = 19;
  const MAX_ROWS = 4;
  const MIN_ZOOM = 0.1;
  const MAX_ZOOM = 2.5;

  const KIND_GLYPH = {
    function: "ƒ",
    method: "ƒ",
    class: "C",
    interface: "I",
    type: "T",
    enum: "E",
    variable: "v",
    property: "p",
    namespace: "N",
    module: "•",
  };
  const CHANGE_LETTER = { created: "A", modified: "M", deleted: "D" };
  const CHANGE_LABEL = { created: "Created", modified: "Modified", deleted: "Deleted" };
  const SYMBOL_MARK = { added: "+", modified: "~", removed: "−" };

  /** 16×16 stroke icons, as in Turn Flow: [tag, ...attrs]. */
  const ICONS = {
    prev: [["path", "M10 3L5 8l5 5"]],
    next: [["path", "M6 3l5 5-5 5"]],
    warning: [["path", "M8 1.75l6.5 12H1.5z"], ["path", "M8 6.25v3.5M8 11.75v.25"]],
    link: [["path", "M9.5 2.5h4v4M13.5 2.5 8 8M12 9.5V13.5H2.5V4H6.5"]],
    search: [["circle", 7, 7, 4.5], ["path", "M10.4 10.4 14 14"]],
    plus: [["path", "M8 3v10M3 8h10"]],
    minus: [["path", "M3 8h10"]],
    fit: [["path", "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"]],
    diff: [["path", "M4.5 2.5v11M2.5 4.5h4M9.5 11.5h4M11.5 2.5v4M9.5 4.5h4"]],
    file: [["path", "M3.5 1.5h6l3 3v10h-9z"], ["path", "M9.5 1.5v3h3"]],
    flow: [["circle", 3.5, 3.5, 1.75], ["circle", 12.5, 8, 1.75], ["circle", 3.5, 12.5, 1.75], ["path", "M5 4.5l6 2.8M5 11.5l6-2.8"]],
    target: [["circle", 8, 8, 5], ["circle", 8, 8, 1.5]],
    expand: [["path", "M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"]],
  };

  /** @type {any} */
  let model = null;
  /** The last progress report of the first index build. */
  /** @type {{ done: number, total: number } | null} */
  let progress = null;
  /** @type {string | undefined} */
  let loadError;

  const saved = vscode.getState() || {};
  const filters = Object.assign(
    { created: false, modified: true, deleted: false, dependencies: false, dependents: false, indirect: false, shared: false, impact: false },
    saved.filters || {},
  );
  /** Node id → node, and how many files in the graph import each node. */
  /** @type {Map<string, any>} */
  let modelById = new Map();
  /** @type {Map<string, number>} */
  let inCounts = new Map();
  /** Full screen: only the toolbar and the graph are shown. */
  let expanded = false;
  let query = "";
  /** @type {string | null} */
  let selectedId = null;
  /** @type {any} */
  let selectedSymbol = null;
  /** @type {string | null} */
  let hoverId = null;
  /** Zoom and pan, kept per message so going back to one restores its view. */
  /** @type {Map<string, { zoom: number, x: number, y: number }>} */
  const views = new Map();
  let view = { zoom: 1, x: 0, y: 0 };
  let currentKey = "";
  /** File diffs received, by `${key}|${path}`. */
  /** @type {Map<string, any>} */
  const detailCache = new Map();
  /** Cached diffs that may be out of date: shown until the new one arrives. */
  /** @type {Set<string>} */
  const staleDetails = new Set();

  // The parts of the page that persist between renders, so the search box keeps focus.
  const head = el("header", { class: "head" });
  const statsBar = el("div", { class: "cf-stats", "aria-label": "Change statistics" });
  const banners = el("div", { class: "cf-banners" });
  const toolbar = buildToolbar();
  const viewport = el("div", { class: "cf-viewport", tabindex: "0", "aria-label": "Change graph. Scroll to pan, Ctrl or Cmd with scroll to zoom." });
  const world = el("div", { class: "cf-world" });
  viewport.append(world);
  const details = el("aside", { class: "cf-details", "aria-label": "File details" });
  const legendHost = el("div", { class: "cf-legend-host" });
  const indexLine = el("p", { class: "cf-index muted" });
  const status = el("div", { class: "cf-status", role: "status" });
  const hint = el("div", { class: "cf-hint", role: "note" });
  hint.hidden = true;
  const main = el("div", { class: "cf-main" }, el("div", { class: "cf-canvas" }, viewport, status, hint), details);
  app.append(head, statsBar, banners, toolbar.root, main, legendHost, indexLine);

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) {
      return;
    }
    if (msg.type === "render") {
      progress = null;
      loadError = msg.error;
      render(msg.model);
    } else if (msg.type === "progress") {
      if (!model || model.key !== msg.key) {
        progress = { done: msg.done, total: msg.total };
        showLoading();
      }
    } else if (msg.type === "details") {
      onDetails(msg);
    }
  });
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", () => applyView());
  vscode.postMessage({ type: "ready" });
  showLoading();

  // ---- Model → page ---------------------------------------------------------------

  function showLoading() {
    if (model) {
      return;
    }
    const text = progress && progress.total
      ? `Indexing the project's imports (${progress.done} of ${progress.total} files)… This happens once; later messages reuse it.`
      : "Building the change flow…";
    head.replaceChildren();
    status.replaceChildren(el("p", { class: "muted" }, text));
    status.hidden = false;
  }

  /** @param {any} next */
  function render(next) {
    const sameTurn = model && next && model.key === next.key;
    model = next;
    banners.replaceChildren();
    if (!model) {
      head.replaceChildren();
      statsBar.replaceChildren();
      world.replaceChildren();
      details.replaceChildren();
      legendHost.replaceChildren();
      indexLine.textContent = "";
      status.hidden = false;
      status.replaceChildren(
        loadError
          ? el("div", { class: "banner error", role: "alert" }, icon("warning"), el("div", {}, el("strong", {}, "Could not build the change flow"), el("div", { class: "banner-text" }, loadError)))
          : el("p", { class: "muted" }, "This message is no longer available. The session or checkpoint may have been removed."),
      );
      return;
    }
    if (!sameTurn) {
      if (currentKey) {
        views.set(currentKey, { ...view });
      }
      currentKey = model.key;
      selectedId = null;
      selectedSymbol = null;
      hoverId = null;
    }
    if (model.key.endsWith(":pending")) {
      // Not closed into a checkpoint yet, so its diffs can have changed.
      for (const k of detailCache.keys()) {
        if (k.startsWith(`${model.key}|`)) {
          staleDetails.add(k);
        }
      }
    }
    modelById = new Map(model.nodes.map((/** @type {any} */ n) => [n.id, n]));
    inCounts = new Map();
    for (const e of model.edges) {
      inCounts.set(e.to, (inCounts.get(e.to) || 0) + 1);
    }
    renderHead();
    renderStats();
    renderBanners();
    updateToolbar();
    renderLegend();
    renderIndexLine();
    const restore = sameTurn ? view : views.get(model.key);
    drawGraph(restore ? "keep" : "fit", restore);
    if (selectedId && !graph.byId.has(selectedId)) {
      selectedId = null;
      selectedSymbol = null;
    }
    app.classList.toggle("has-selection", !!selectedId);
    const top = sameTurn ? details.scrollTop : 0;
    renderDetails();
    details.scrollTop = top;
    requestDetails(selectedId);
  }

  function renderHead() {
    const nav = el(
      "div",
      { class: "nav" },
      iconButton("prev", "Previous message", () => vscode.postMessage({ type: "navigate", delta: -1 }), !model.hasPrev),
      el("span", { class: "position" }, model.position),
      iconButton("next", "Next message", () => vscode.postMessage({ type: "navigate", delta: 1 }), !model.hasNext),
    );
    const select = /** @type {HTMLSelectElement} */ (el("select", { class: "cf-select", "aria-label": "Choose a message", title: "Choose a message" }));
    model.turns.forEach((/** @type {any} */ t, /** @type {number} */ i) => {
      const o = el("option", { value: t.id || "" }, `${i + 1}. ${t.label} (${t.files} file${t.files === 1 ? "" : "s"})`);
      if (t.current) {
        o.setAttribute("selected", "");
      }
      select.append(o);
    });
    select.addEventListener("change", () => vscode.postMessage({ type: "selectTurn", id: select.value || undefined }));
    const badges = el(
      "div",
      { class: "badges" },
      el("span", { class: `agent agent-${model.agent}` }, agentName(model.agent)),
      model.live ? el("span", { class: "live" }, el("span", { class: "live-dot" }), "Live") : null,
      el("span", { class: "session", title: "Session" }, model.sessionTitle),
    );
    const flow = el("button", { class: "button secondary", type: "button", title: "Back to this message's steps" }, icon("flow"), "Open Turn Flow");
    flow.addEventListener("click", () => vscode.postMessage({ type: "openTurnFlow" }));
    const prompt = el("p", { class: "prompt" }, model.label);
    head.replaceChildren(
      el("div", { class: "head-top" }, nav, badges, model.turns.length > 1 ? select : null, flow),
      prompt,
    );
  }

  function renderStats() {
    const s = model.stats;
    const chip = (/** @type {string} */ text, /** @type {string} */ cls, /** @type {string} */ title) => el("span", { class: `cf-chip ${cls || ""}`, title: title || "" }, text);
    const files = s.created + s.modified + s.deleted;
    const parts = [
      chip(`${files} file${files === 1 ? "" : "s"} changed`, "", "Files this message created, modified or deleted"),
    ];
    if (s.created) {
      parts.push(chip(`${s.created} created`, "c-created", ""));
    }
    if (s.modified) {
      parts.push(chip(`${s.modified} modified`, "c-modified", ""));
    }
    if (s.deleted) {
      parts.push(chip(`${s.deleted} deleted`, "c-deleted", ""));
    }
    parts.push(chip(`+${s.added}  −${s.removed} lines`, "c-lines", "Lines added and removed across the changed files"));
    const symbols = s.symbolsAdded + s.symbolsModified + s.symbolsRemoved;
    if (symbols) {
      parts.push(
        chip(
          `${symbols} function/class change${symbols === 1 ? "" : "s"}`,
          "",
          `${s.symbolsAdded} added, ${s.symbolsModified} modified, ${s.symbolsRemoved} removed`,
        ),
      );
    }
    if (s.dependents) {
      parts.push(chip(`${s.dependents} dependent${s.dependents === 1 ? "" : "s"}${s.indirectDependents ? ` (${s.indirectDependents} indirect)` : ""}`, "", "Files that import the changed files, directly or through other files"));
    }
    if (s.impactedFiles) {
      parts.push(chip(`${s.impactedFiles} use changed code`, "c-impact", "Files with a function or class that uses a symbol this message changed"));
    }
    if (s.dependencies) {
      parts.push(chip(`${s.dependencies} imported`, "", "Unchanged files the changed files import"));
    }
    statsBar.replaceChildren(...parts);
  }

  function renderBanners() {
    banners.replaceChildren();
    if (model.unavailable) {
      banners.append(el("div", { class: "banner error", role: "alert" }, icon("warning"), el("div", {}, el("strong", {}, "Nothing to show"), el("div", { class: "banner-text" }, model.unavailable))));
      return;
    }
    if (model.analysis.method === "text") {
      banners.append(
        el(
          "div",
          { class: "banner error", role: "alert" },
          icon("warning"),
          el("div", {}, el("strong", {}, "Functions and classes are not available"), el("div", { class: "banner-text" }, model.notes.find((/** @type {string} */ n) => /analyzer/.test(n)) || "The code analyzer is not available.")),
        ),
      );
    }
    // Notes about how complete the graph is are kept out of the way: they are
    // one click from view, but do not push the graph down.
    const notes = model.notes.filter((/** @type {string} */ note) => !(model.analysis.method === "text" && /analyzer/.test(note)));
    if (notes.length) {
      const list = el("ul", { class: "cf-notes-list" });
      for (const note of notes) {
        list.append(el("li", {}, note));
      }
      banners.append(el("details", { class: "cf-notes" }, el("summary", {}, `Notes (${notes.length})`), list));
    }
  }

  function renderLegend() {
    const item = (/** @type {string} */ swatch, /** @type {string} */ text) =>
      el("span", { class: "legend-item" }, el("span", { class: `swatch ${swatch}`, "aria-hidden": "true" }), text);
    legendHost.replaceChildren(
      el("details", { class: "cf-legend-menu" }, el("summary", {}, "Legend"), el(
        "div",
        { class: "legend", "aria-label": "Legend" },
        item("swatch-created", "Created"),
        item("swatch-modified", "Modified"),
        item("swatch-deleted", "Deleted"),
        item("swatch-dependent", "Not changed: imports a changed file, or is imported by one"),
        item("swatch-import", "Arrow: imports"),
        item("swatch-impact", "Thick arrow: uses a changed function or class"),
        item("swatch-added", "Import added in this message"),
        item("swatch-broken", "Imports a file this message deleted"),
        item("swatch-down", "On hover: what it imports"),
        item("swatch-up", "On hover: what imports it"),
        item("swatch-indirect", "Dotted: through other files"),
      )),
    );
  }

  function renderIndexLine() {
    const i = model.index;
    indexLine.textContent = i.sourceFiles
      ? `Import index: ${i.sourceFiles.toLocaleString()} source files · ${i.parsed.toLocaleString()} read, ${i.reused.toLocaleString()} reused from the saved index · ${i.ms} ms. Only the files in this graph were analyzed in depth.`
      : "";
    if (i.sourceFiles) {
      const again = el("button", { class: "text-button", type: "button", title: "Throw the saved index away and read every source file again" }, "Rebuild index");
      again.addEventListener("click", () => vscode.postMessage({ type: "reindex" }));
      indexLine.append(" ", again);
    }
  }

  // ---- Toolbar ---------------------------------------------------------------------

  function buildToolbar() {
    const search = /** @type {HTMLInputElement} */ (el("input", { type: "search", class: "cf-search", id: "cf-search", placeholder: "Search files, functions, classes…", "aria-label": "Search the graph", autocomplete: "off", spellcheck: "false" }));
    const count = el("span", { class: "cf-count muted", "aria-live": "polite" });
    search.addEventListener("input", () => {
      query = search.value.trim().toLowerCase();
      applySearch();
      if (!selectedId) {
        renderDetails(); // The overview list follows the search.
      }
    });
    search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        stepMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        search.value = "";
        query = "";
        applySearch();
        search.blur();
        if (!selectedId) {
          renderDetails();
        }
      }
    });
    const box = el("label", { class: "cf-searchbox" }, icon("search"), search, count);

    /** @type {Record<string, HTMLInputElement>} */
    const boxes = {};
    const check = (/** @type {string} */ key, /** @type {string} */ label, /** @type {string} */ title) => {
      const input = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox" }));
      input.checked = !!filters[key];
      input.addEventListener("change", () => {
        filters[key] = input.checked;
        vscode.setState({ ...(vscode.getState() || {}), filters });
        drawGraph("fit"); // The set of files changed: fit the new graph.
        renderDetails();
      });
      boxes[key] = input;
      return el("label", { class: "cf-check", title }, input, label);
    };
    const filterRow = el(
      "div",
      { class: "cf-filters", role: "group", "aria-label": "Filter the graph" },
      check("created", "Created", "Show created files"),
      check("modified", "Modified", "Show modified files"),
      check("deleted", "Deleted", "Show deleted files"),
      el("span", { class: "cf-sep", "aria-hidden": "true" }),
      check("dependencies", "Imported", "Show unchanged files the changed files import"),
      check("dependents", "Dependents", "Show files that import the changed files"),
      check("indirect", "Indirect", "Show dependents that reach the changed files only through other files"),
      el("span", { class: "cf-sep", "aria-hidden": "true" }),
      check("shared", "Shared only", "Hide unchanged files that connect to only one changed file"),
      check("impact", "Impact only", "Hide unchanged files that do not use a changed function or class"),
    );

    const zoomLabel = el("span", { class: "cf-zoom muted", "aria-live": "off" }, "100%");
    const expandButton = iconButton("expand", "Full screen: hide everything but the graph (E)", () => toggleExpanded());
    expandButton.setAttribute("aria-pressed", "false");
    const zoom = el(
      "div",
      { class: "cf-zoombar", role: "group", "aria-label": "Zoom" },
      iconButton("minus", "Zoom out (−)", () => zoomBy(1 / 1.25)),
      zoomLabel,
      iconButton("plus", "Zoom in (+)", () => zoomBy(1.25)),
      iconButton("fit", "Fit to screen (F)", () => fitView()),
      iconButton("target", "Center on the selected file", () => centerOnSelected()),
      expandButton,
    );
    // The filters live in a menu so the toolbar stays one row and the graph keeps its height.
    const filterMenu = el("details", { class: "cf-filter-menu" }, el("summary", { title: "Choose which files are shown" }, "Filters"), filterRow);
    const root = el("div", { class: "cf-toolbar" }, box, filterMenu, zoom);
    return { root, boxes, count, zoomLabel, expandButton };
  }

  function updateToolbar() {
    for (const [key, input] of Object.entries(toolbar.boxes)) {
      input.checked = !!filters[key];
    }
  }

  // ---- Graph: build, layout, draw ----------------------------------------------------

  /**
   * @typedef {{ id: string, data: any, x: number, y: number, w: number, h: number, layer: number, el: HTMLElement }} GNode
   * @typedef {{ from: GNode, to: GNode, data: any, g: SVGGElement, back: boolean, fromOffset: number, toOffset: number }} GEdge
   */
  /** @type {{ nodes: GNode[], edges: GEdge[], byId: Map<string, GNode>, width: number, height: number, out: Map<GNode, GEdge[]>, inn: Map<GNode, GEdge[]>, labels: { text: string, x: number, y: number }[] }} */
  let graph = { nodes: [], edges: [], byId: new Map(), width: 0, height: 0, out: new Map(), inn: new Map(), labels: [] };

  /** The files directly connected to the selected file. */
  function neighborIds() {
    /** @type {Set<string>} */
    const near = new Set();
    if (selectedId) {
      for (const e of model.edges) {
        if (e.from === selectedId) {
          near.add(e.to);
        } else if (e.to === selectedId) {
          near.add(e.from);
        }
      }
    }
    return near;
  }

  /**
   * The files the graph shows: what the filters allow, plus the selected file
   * and everything directly connected to it. Selecting a file is how you ask
   * to see its connections, so they appear even when filtered out.
   */
  function visibleSet() {
    const near = neighborIds();
    const nodes = model.nodes.filter((/** @type {any} */ n) => n.id === selectedId || near.has(n.id) || passesFilters(n));
    const ids = new Set(nodes.map((/** @type {any} */ n) => n.id));
    // A file shown only because it connects to the selected file keeps just
    // that connection, so the focus view stays compact: what imports the
    // selected file on the left, what it imports on the right.
    const base = new Set(nodes.filter((/** @type {any} */ n) => passesFilters(n)).map((/** @type {any} */ n) => n.id));
    const edges = model.edges.filter(
      (/** @type {any} */ e) =>
        ids.has(e.from) && ids.has(e.to) && (!selectedId || e.from === selectedId || e.to === selectedId || (base.has(e.from) && base.has(e.to))),
    );
    return { nodes, edges };
  }

  /** Identifies what is on screen, to tell whether a selection changes the layout. */
  function signature() {
    const { nodes, edges } = visibleSet();
    return nodes.map((/** @type {any} */ n) => n.id).join("|") + "#" + edges.map((/** @type {any} */ e) => `${e.from}>${e.to}`).join("|");
  }

  /** @param {any} n */
  function passesFilters(n) {
    if (n.role === "changed") {
      return !!filters[n.status];
    }
    if (n.role === "dependency" && !filters.dependencies) {
      return false;
    }
    if (n.role === "dependent" && (!filters.dependents || (n.depth > 1 && !filters.indirect))) {
      return false;
    }
    if (filters.shared && !n.shared) {
      return false;
    }
    if (filters.impact && !(n.affected && n.affected.length)) {
      return false;
    }
    return true;
  }

  /** @param {any} n */
  function nodeHeight(n) {
    const rows = Math.min(rowsOf(n).length, MAX_ROWS) + (rowsOf(n).length > MAX_ROWS ? 1 : 0);
    return HEAD_H + (rows ? rows * ROW_H + 8 : 0);
  }

  /**
   * The lines listed inside a node: the functions and classes a changed file
   * changed, or the ones in an unchanged file that use changed code.
   * @param {any} n
   * @returns {any[]}
   */
  function rowsOf(n) {
    if (n.role === "changed") {
      return n.symbols.map((/** @type {any} */ s) => ({ kind: s.kind, name: s.name, mark: SYMBOL_MARK[s.change], cls: `sym-${s.change}`, badge: s.usedBy ? String(s.usedBy) : "", title: `${s.change} ${s.kind} ${s.name}${s.usedBy ? ` · used by ${s.usedBy} file${s.usedBy === 1 ? "" : "s"}` : ""}` }));
    }
    return (n.affected || []).map((/** @type {any} */ d) => ({ kind: d.kind, name: d.name, mark: "→", cls: "sym-uses", badge: "", title: `${d.name} uses ${d.uses.join(", ")}` }));
  }

  /** @param {"fit" | "keep"} mode @param {{ zoom: number, x: number, y: number }} [restore] */
  function drawGraph(mode, restore) {
    world.replaceChildren();
    status.hidden = true;
    const { nodes: visible, edges: edgeData } = visibleSet();
    graph = layout(visible, edgeData);
    // With many arrows, plain ones fade so the highlighted ones can be followed.
    world.classList.toggle("dense", graph.edges.length > 40);

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "cf-edges");
    svg.setAttribute("width", String(graph.width));
    svg.setAttribute("height", String(graph.height));
    svg.setAttribute("aria-hidden", "true");
    for (const e of graph.edges) {
      const geo = edgeGeometry(e);
      const g = document.createElementNS(SVG_NS, "g");
      const d = e.data;
      g.setAttribute("class", `edge edge-${d.kind}${d.impact.length ? " impact" : ""}${d.typeOnly ? " type-only" : ""}`);
      const title = document.createElementNS(SVG_NS, "title");
      title.textContent = edgeTitle(e);
      const line = document.createElementNS(SVG_NS, "path");
      line.setAttribute("class", "line");
      line.setAttribute("d", geo.d);
      const head = document.createElementNS(SVG_NS, "path");
      head.setAttribute("class", "head");
      head.setAttribute("d", `M${geo.end[0] - 8 * geo.dir},${geo.end[1] - 4.5} L${geo.end[0]},${geo.end[1]} L${geo.end[0] - 8 * geo.dir},${geo.end[1] + 4.5} Z`);
      g.append(title, line, head);
      svg.append(g);
      e.g = g;
    }
    world.append(svg);
    world.style.width = `${graph.width}px`;
    world.style.height = `${graph.height}px`;
    for (const lane of graph.labels) {
      const label = el("div", { class: "cf-lane", title: lane.text }, lane.text);
      label.style.left = `${lane.x}px`;
      label.style.top = `${lane.y}px`;
      world.append(label);
    }
    for (const n of graph.nodes) {
      world.append(n.el);
    }
    if (!graph.nodes.length) {
      status.hidden = false;
      status.replaceChildren(
        el("p", { class: "muted" }, model.nodes.length ? "Every file is hidden by the filters." : model.stats.created + model.stats.modified + model.stats.deleted === 0 ? "This message changed no files." : "No files to show."),
      );
    }
    if (mode === "fit") {
      fitView();
    } else if (restore) {
      view = { ...restore };
      applyView();
    } else {
      applyView();
    }
    if (selectedId) {
      graph.byId.get(selectedId)?.el.classList.add("selected");
    }
    applySearch();
    applyHighlight();
  }

  /**
   * Layered layout: every import points to the right, so the files that use
   * changed code are on the left, the changed files in the middle where they
   * import each other, and what they import on the right.
   * @param {any[]} nodes
   * @param {any[]} edgeData
   */
  function layout(nodes, edgeData) {
    /** @type {GNode[]} */
    const gnodes = nodes.map((data) => ({ id: data.id, data, x: 0, y: 0, w: NODE_W, h: nodeHeight(data), layer: 0, el: buildNode(data) }));
    /** @type {Map<string, GNode>} */
    const byId = new Map(gnodes.map((n) => [n.id, n]));
    /** @type {GEdge[]} */
    const gedges = [];
    for (const d of edgeData) {
      const from = byId.get(d.from);
      const to = byId.get(d.to);
      if (from && to && from !== to) {
        gedges.push({ from, to, data: d, g: /** @type {any} */ (null), back: false, fromOffset: 0, toOffset: 0 });
      }
    }
    /** @type {Map<GNode, GEdge[]>} */
    const out = new Map(gnodes.map((n) => [n, []]));
    /** @type {Map<GNode, GEdge[]>} */
    const inn = new Map(gnodes.map((n) => [n, []]));
    for (const e of gedges) {
      out.get(e.from)?.push(e);
      inn.get(e.to)?.push(e);
    }

    // Break import cycles: an edge that closes a cycle is drawn backwards.
    /** @type {Map<GNode, number>} */
    const state = new Map();
    /** @param {GNode} u */
    const dfs = (u) => {
      state.set(u, 1);
      for (const e of out.get(u) || []) {
        const s = state.get(e.to);
        if (s === 1) {
          e.back = true;
        } else if (!s) {
          dfs(e.to);
        }
      }
      state.set(u, 2);
    };
    for (const n of gnodes.slice().sort(byPath)) {
      if (!state.get(n)) {
        dfs(n);
      }
    }
    // Longest-path layers over the remaining edges.
    /** @type {Map<GNode, number>} */
    const indeg = new Map(gnodes.map((n) => [n, (inn.get(n) || []).filter((e) => !e.back).length]));
    const queue = gnodes.filter((n) => indeg.get(n) === 0).sort(byPath);
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      for (const e of out.get(u) || []) {
        if (e.back) {
          continue;
        }
        e.to.layer = Math.max(e.to.layer, u.layer + 1);
        indeg.set(e.to, /** @type {number} */ (indeg.get(e.to)) - 1);
        if (indeg.get(e.to) === 0) {
          queue.push(e.to);
        }
      }
    }
    // Files with no visible links wait below the graph.
    const linked = gnodes.filter((n) => (out.get(n) || []).length || (inn.get(n) || []).length);
    const loose = gnodes.filter((n) => !linked.includes(n)).sort(byPath);
    const layers = /** @type {GNode[][]} */ ([]);
    for (const n of linked) {
      (layers[n.layer] = layers[n.layer] || []).push(n);
    }
    for (let i = 0; i < layers.length; i++) {
      layers[i] = (layers[i] || []).sort(byPath);
    }
    // Reduce crossings: order each layer by the average position of its neighbours.
    /** @type {Map<GNode, number>} */
    const pos = new Map();
    const settle = () => layers.forEach((col) => col.forEach((n, i) => pos.set(n, i)));
    settle();
    const bary = (/** @type {GNode} */ n, /** @type {boolean} */ forward) => {
      const es = forward ? inn.get(n) || [] : out.get(n) || [];
      if (!es.length) {
        return /** @type {number} */ (pos.get(n));
      }
      return es.reduce((sum, e) => sum + /** @type {number} */ (pos.get(forward ? e.from : e.to)), 0) / es.length;
    };
    for (let pass = 0; pass < 4; pass++) {
      const forward = pass % 2 === 0;
      const order = forward ? layers.map((_, i) => i) : layers.map((_, i) => layers.length - 1 - i);
      for (const li of order) {
        layers[li].sort((a, b) => bary(a, forward) - bary(b, forward) || byPath(a, b));
        layers[li].forEach((n, i) => pos.set(n, i));
      }
    }
    // Coordinates.
    const colHeights = layers.map((col) => col.reduce((sum, n) => sum + n.h, 0) + Math.max(0, col.length - 1) * GAP_Y);
    const tallest = Math.max(0, ...colHeights);
    layers.forEach((col, li) => {
      let y = PAD + (tallest - colHeights[li]) / 2;
      for (const n of col) {
        n.x = PAD + li * (NODE_W + GAP_X);
        n.y = y;
        y += n.h + GAP_Y;
      }
    });
    let width = PAD * 2 + Math.max(0, layers.length) * NODE_W + Math.max(0, layers.length - 1) * GAP_X;
    let height = PAD * 2 + tallest;
    // Files with no visible links are laid out in a grid, grouped by folder,
    // so a message that touched many files reads like a list of changes.
    const labels = /** @type {{ text: string, x: number, y: number }[]} */ ([]);
    if (loose.length) {
      const COLS = 4;
      const GAP_GRID = 20;
      /** @type {Map<string, GNode[]>} */
      const folders = new Map();
      for (const n of loose) {
        const dir = splitPath(n.id).dir || "(workspace root)";
        const list = folders.get(dir);
        if (list) {
          list.push(n);
        } else {
          folders.set(dir, [n]);
        }
      }
      let y = linked.length ? height : PAD;
      for (const [dir, list] of [...folders].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        labels.push({ text: `${dir}  ·  ${list.length} file${list.length === 1 ? "" : "s"}`, x: PAD, y });
        y += 26;
        for (let i = 0; i < list.length; i += COLS) {
          const row = list.slice(i, i + COLS);
          const rowH = Math.max(...row.map((n) => n.h));
          row.forEach((n, j) => {
            n.x = PAD + j * (NODE_W + GAP_GRID);
            n.y = y;
          });
          y += rowH + GAP_Y;
        }
        y += 12;
      }
      height = y + PAD - GAP_Y;
      const used = Math.min(COLS, loose.length);
      width = Math.max(width, PAD * 2 + used * NODE_W + (used - 1) * GAP_GRID);
    }
    // Spread the ends of edges along a node's side.
    for (const list of [out, inn]) {
      const isOut = list === out;
      for (const es of list.values()) {
        const sorted = es.slice().sort((a, b) => (isOut ? a.to.y - b.to.y : a.from.y - b.from.y));
        const step = sorted.length > 1 ? 9 : 0;
        sorted.forEach((e, i) => {
          const off = (i - (sorted.length - 1) / 2) * step;
          if (isOut) {
            e.fromOffset = off;
          } else {
            e.toOffset = off;
          }
        });
      }
    }
    for (const n of gnodes) {
      n.el.style.left = `${n.x}px`;
      n.el.style.top = `${n.y}px`;
      n.el.style.width = `${n.w}px`;
      n.el.style.height = `${n.h}px`;
    }
    return { nodes: gnodes, edges: gedges, byId, width: width + (gedges.some((e) => e.back) ? 40 : 0), height, out, inn, labels };
  }

  /** @param {GNode} a @param {GNode} b */
  function byPath(a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  /** @param {GEdge} e */
  function edgeGeometry(e) {
    const a = e.from;
    const b = e.to;
    const ay = a.y + a.h / 2 + e.fromOffset;
    const by = b.y + b.h / 2 + e.toOffset;
    if (!e.back && b.layer > a.layer) {
      const x1 = a.x + a.w;
      const x2 = b.x;
      const dx = Math.max(30, (x2 - x1) / 2);
      return { d: `M${x1},${ay} C${x1 + dx},${ay} ${x2 - dx},${by} ${x2},${by}`, end: [x2, by], dir: 1 };
    }
    // A cycle: leave from the left side and come back into the right side.
    const x1 = a.x;
    const x2 = b.x + b.w;
    const dx = Math.max(40, Math.abs(x1 - x2) / 2 + 30);
    return { d: `M${x1},${ay} C${x1 - dx},${ay} ${x2 + dx},${by} ${x2},${by}`, end: [x2, by], dir: -1 };
  }

  /** @param {GEdge} e */
  function edgeTitle(e) {
    const d = e.data;
    const from = baseName(d.from);
    const to = baseName(d.to);
    const lines = [`${from} imports ${to}${d.kind === "added" ? " (new in this message)" : d.kind === "broken" ? " (a file this message deleted)" : ""}`];
    if (d.names.length) {
      lines.push(`Names: ${d.names.join(", ")}${d.typeOnly ? " (types only)" : ""}`);
    }
    if (d.impact.length) {
      lines.push(`Uses changed: ${d.impact.join(", ")}`);
    }
    return lines.join("\n");
  }

  /** @param {any} n */
  function buildNode(n) {
    const changed = n.role === "changed";
    const { name, dir } = splitPath(n.id);
    const classes = [
      "cf-node",
      `role-${n.role}`,
      changed ? `status-${n.status}` : n.depth > 1 ? "indirect" : "",
      n.shared ? "shared" : "",
    ].filter(Boolean);
    const title = el("span", { class: "cf-title" });
    if (changed) {
      title.append(el("span", { class: `letter change-${n.status}`, title: CHANGE_LABEL[n.status] }, CHANGE_LETTER[n.status]));
    }
    title.append(el("span", { class: "cf-name" }, name));
    const meta = el("span", { class: "cf-meta" });
    const importedBy = inCounts.get(n.id) || 0;
    if (changed && importedBy) {
      meta.append(el("span", { class: "cf-in", title: `${importedBy} file${importedBy === 1 ? "" : "s"} in this graph import it. Select the file to see them.` }, `← ${importedBy}`));
    }
    if (changed && n.added !== undefined) {
      meta.append(el("span", { class: "cf-add" }, `+${n.added}`), el("span", { class: "cf-del" }, `−${n.removed}`));
    } else if (!changed) {
      meta.append(el("span", { class: "cf-role", title: roleTitle(n) }, n.role === "dependency" ? "imported" : n.depth > 1 ? `dependent · ${n.depth}` : "dependent"));
    }
    const rows = rowsOf(n);
    const list = el("ul", { class: "cf-rows" });
    for (const r of rows.slice(0, MAX_ROWS)) {
      list.append(
        el(
          "li",
          { class: `cf-row ${r.cls}`, title: r.title },
          el("span", { class: "cf-glyph" }, KIND_GLYPH[r.kind] || "•"),
          el("span", { class: "cf-mark" }, r.mark),
          el("span", { class: "cf-rowname" }, r.name),
          r.badge ? el("span", { class: "cf-badge", title: "Files using it" }, r.badge) : null,
        ),
      );
    }
    if (rows.length > MAX_ROWS) {
      list.append(el("li", { class: "cf-row cf-more" }, `+${rows.length - MAX_ROWS} more`));
    }
    const button = el(
      "button",
      { class: classes.join(" "), type: "button", "data-id": n.id, "aria-label": `${name}, ${changed ? CHANGE_LABEL[n.status].toLowerCase() : roleTitle(n)}` },
      el("span", { class: "cf-head" }, title, meta),
      el("span", { class: "cf-dir" }, dir || "(workspace root)"),
      rows.length ? list : null,
    );
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      select(n.id);
    });
    button.addEventListener("dblclick", () => vscode.postMessage({ type: "openFile", path: n.id }));
    button.addEventListener("mouseenter", () => {
      hoverId = n.id;
      applyHighlight();
    });
    button.addEventListener("mouseleave", () => {
      hoverId = null;
      applyHighlight();
    });
    button.addEventListener("focus", () => {
      hoverId = n.id;
      applyHighlight();
    });
    button.addEventListener("blur", () => {
      hoverId = null;
      applyHighlight();
    });
    return button;
  }

  /** @param {any} n */
  function roleTitle(n) {
    return n.role === "dependency" ? "imported by a changed file" : n.depth > 1 ? `dependent, ${n.depth} imports away from a changed file` : "imports a changed file";
  }

  // ---- Highlighting ---------------------------------------------------------------

  /**
   * Distance in edges from `start` along `edges` (1 = direct).
   * @param {GNode} start
   * @param {Map<GNode, GEdge[]>} edges
   * @param {(e: GEdge) => GNode} next
   */
  function reach(start, edges, next) {
    /** @type {Map<GNode, number>} */
    const depth = new Map([[start, 0]]);
    const queue = [start];
    for (let i = 0; i < queue.length; i++) {
      const node = queue[i];
      for (const e of edges.get(node) || []) {
        const other = next(e);
        if (!depth.has(other)) {
          depth.set(other, /** @type {number} */ (depth.get(node)) + 1);
          queue.push(other);
        }
      }
    }
    return depth;
  }

  const HL = ["hl", "hl-self", "hl-down", "hl-up", "indirect-hl", "sym-hit"];

  /**
   * Light up what the hovered (else the selected) file is connected to: blue
   * for what it imports, purple for what imports it; direct links solid,
   * links through other files dotted. A selected symbol instead lights the
   * files that use that symbol.
   */
  function applyHighlight() {
    for (const n of graph.nodes) {
      n.el.classList.remove(...HL);
    }
    for (const e of graph.edges) {
      e.g.classList.remove(...HL);
    }
    world.classList.remove("focusing");
    const id = hoverId || selectedId;
    const target = id ? graph.byId.get(id) : undefined;
    if (!target) {
      return;
    }
    world.classList.add("focusing");
    if (selectedSymbol && !hoverId && selectedSymbol.id === target.id) {
      target.el.classList.add("hl", "hl-self");
      for (const e of graph.edges) {
        if (e.to === target && e.data.impact.some((/** @type {string} */ x) => selectedSymbol.names.includes(x))) {
          e.g.classList.add("hl", "hl-up");
          e.from.el.classList.add("hl", "hl-up", "sym-hit");
        }
      }
      return;
    }
    const down = reach(target, graph.out, (e) => e.to);
    const up = reach(target, graph.inn, (e) => e.from);
    target.el.classList.add("hl", "hl-self");
    for (const [n, d] of down) {
      if (n !== target) {
        n.el.classList.add("hl", "hl-down");
        n.el.classList.toggle("indirect-hl", d > 1);
      }
    }
    for (const [n, d] of up) {
      const dd = down.get(n);
      if (n !== target && (dd === undefined || d < dd)) {
        n.el.classList.remove("hl-down");
        n.el.classList.add("hl", "hl-up");
        n.el.classList.toggle("indirect-hl", d > 1);
      }
    }
    for (const e of graph.edges) {
      if (down.has(e.from)) {
        e.g.classList.add("hl", "hl-down");
        e.g.classList.toggle("indirect-hl", e.from !== target);
      } else if (up.has(e.to)) {
        e.g.classList.add("hl", "hl-up");
        e.g.classList.toggle("indirect-hl", e.to !== target);
      }
    }
  }

  // ---- Selection and details ----------------------------------------------------------

  /** @param {string | null} id */
  function select(id) {
    const before = signature();
    selectedId = id;
    selectedSymbol = null;
    if (signature() !== before) {
      // The file's connections appear (or go away): lay the graph out again and
      // fit it. If it is too big to fit at a readable size, at least bring the
      // selected file to the middle.
      drawGraph("fit");
      if (id && !hint.hidden) {
        centerOnSelected();
      }
    } else {
      for (const n of graph.nodes) {
        n.el.classList.toggle("selected", n.id === id);
      }
      applyHighlight();
    }
    app.classList.toggle("has-selection", !!id);
    renderDetails();
    requestDetails(id);
  }

  /**
   * Ask for a file's diff unless an up-to-date one is here.
   * @param {string | null} id
   */
  function requestDetails(id) {
    const n = id ? model.nodes.find((/** @type {any} */ x) => x.id === id) : null;
    const key = `${model.key}|${id}`;
    if (n && n.role === "changed" && n.canDiff && (!detailCache.has(key) || staleDetails.has(key))) {
      vscode.postMessage({ type: "details", path: id });
    }
  }

  /** @param {any} msg */
  function onDetails(msg) {
    if (!model || msg.key !== model.key) {
      return;
    }
    const key = `${msg.key}|${msg.path}`;
    const next = msg.error ? { error: msg.error } : msg.details;
    const same = JSON.stringify(detailCache.get(key)) === JSON.stringify(next);
    detailCache.set(key, next);
    staleDetails.delete(key);
    if (selectedId === msg.path && !same) {
      const top = details.scrollTop;
      renderDetails();
      details.scrollTop = top; // The diff was updated in place: keep the reader's position.
    }
  }

  function renderDetails() {
    details.replaceChildren();
    if (!model) {
      return;
    }
    const n = selectedId ? model.nodes.find((/** @type {any} */ x) => x.id === selectedId) : null;
    if (!n || !graph.byId.has(n.id)) {
      details.append(summaryPanel());
      return;
    }
    const { name, dir } = splitPath(n.id);
    const changed = n.role === "changed";
    const top = el("div", { class: "cf-d-top" });
    top.append(
      el(
        "div",
        { class: "cf-d-title" },
        changed ? el("span", { class: `letter change-${n.status}` }, CHANGE_LETTER[n.status]) : null,
        el("span", { class: `cf-d-name${n.status === "deleted" ? " deleted" : ""}` }, name),
      ),
      el("div", { class: "cf-d-path muted", title: n.id }, n.id),
    );
    const badges = el("div", { class: "cf-d-badges" });
    badges.append(el("span", { class: `cf-chip ${changed ? `c-${n.status}` : ""}` }, changed ? CHANGE_LABEL[n.status] : roleTitle(n)));
    if (n.shared) {
      badges.append(el("span", { class: "cf-chip", title: "Connected to two or more changed files" }, "shared"));
    }
    if (n.analyzed === "text") {
      badges.append(el("span", { class: "cf-chip", title: "Read from the text of its statements, not with a parser" }, "text-based"));
    } else if (n.analyzed === "none" && changed && n.status !== "deleted") {
      badges.append(el("span", { class: "cf-chip", title: "Not analyzed: not source code the analyzer reads, or too large" }, "not analyzed"));
    }
    top.append(badges);
    if (changed && n.added !== undefined) {
      top.append(
        el(
          "div",
          { class: "cf-d-lines" },
          el("span", { class: "cf-add" }, `+${n.added}`),
          " ",
          el("span", { class: "cf-del" }, `−${n.removed}`),
          n.approximate ? el("span", { class: "muted", title: "The file changed too much to compare line by line, so these are upper bounds" }, " (approximate)") : null,
        ),
      );
    }
    const actions = el("div", { class: "cf-d-actions" });
    if (n.status !== "deleted") {
      const open = el("button", { class: "button secondary", type: "button" }, icon("file"), "Open file");
      open.addEventListener("click", () => vscode.postMessage({ type: "openFile", path: n.id }));
      actions.append(open);
    }
    if (changed && n.canDiff) {
      const diff = el("button", { class: "button primary", type: "button" }, icon("diff"), "Open diff");
      diff.addEventListener("click", () => vscode.postMessage({ type: "openDiff", path: n.id }));
      actions.append(diff);
    }
    const focus = el("button", { class: "button secondary", type: "button" }, icon("target"), "Center");
    focus.addEventListener("click", () => centerOnSelected());
    actions.append(focus);
    top.append(actions);
    details.append(top);

    // Functions and classes.
    if (changed) {
      details.append(symbolSection(n));
    } else if (n.affected.length) {
      const list = el("ul", { class: "cf-d-list" });
      for (const d of n.affected) {
        list.append(
          el(
            "li",
            {},
            el("span", { class: "cf-glyph" }, KIND_GLYPH[d.kind] || "•"),
            el("span", { class: "cf-d-sym" }, d.name),
            el("span", { class: "muted" }, d.line ? ` · line ${d.line}` : ""),
            el("div", { class: "cf-d-uses muted" }, `uses ${d.uses.join(", ")}`),
          ),
        );
      }
      details.append(section("Uses changed code", list));
    }

    // Relationships.
    const imports = graph.out.get(/** @type {GNode} */ (graph.byId.get(n.id))) || [];
    const importedBy = graph.inn.get(/** @type {GNode} */ (graph.byId.get(n.id))) || [];
    if (imports.length) {
      details.append(section(`Imports (${imports.length})`, relationList(imports, true)));
    }
    if (importedBy.length) {
      details.append(section(`Imported by (${importedBy.length})`, relationList(importedBy, false)));
    }
    if (!imports.length && !importedBy.length) {
      details.append(el("p", { class: "muted cf-d-note" }, "No visible connections. Hidden files may be connected: check the filters."));
    }

    // Diff.
    if (changed) {
      details.append(diffSection(n));
    }
  }

  /** @param {any} n */
  function symbolSection(n) {
    if (!n.symbols.length) {
      return section("Functions and classes", el("p", { class: "muted cf-d-note" }, n.analyzed === "none" ? "Not analyzed." : n.status === "deleted" ? "The whole file was removed." : "No function or class changed (the change is outside declarations, or only formatting)."));
    }
    const list = el("ul", { class: "cf-d-list symbols" });
    for (const s of n.symbols) {
      const row = el(
        "li",
        { class: `sym-${s.change}` },
        el("span", { class: "cf-glyph" }, KIND_GLYPH[s.kind] || "•"),
        el("span", { class: "cf-mark" }, SYMBOL_MARK[s.change]),
        el("span", { class: "cf-d-sym" }, s.name),
        el("span", { class: "cf-d-symmeta muted" }, `${s.change}${s.line ? ` · line ${s.line}${s.endLine > s.line ? `–${s.endLine}` : ""}` : ""}`),
      );
      if (s.usedBy) {
        const pick = el("button", { class: "text-button cf-d-used", type: "button", title: "Highlight the files that use it", "aria-pressed": String(!!selectedSymbol && selectedSymbol.name === s.name) }, `used by ${s.usedBy}`);
        pick.addEventListener("click", () => {
          selectedSymbol = selectedSymbol && selectedSymbol.name === s.name ? null : { id: n.id, name: s.name, names: s.exportedAs.length ? s.exportedAs : [s.name] };
          applyHighlight();
          renderDetails();
        });
        row.append(pick);
      }
      list.append(row);
    }
    return section(`Functions and classes (${n.symbols.length})`, list);
  }

  /** @param {GEdge[]} edges @param {boolean} outgoing */
  function relationList(edges, outgoing) {
    const list = el("ul", { class: "cf-d-list rel" });
    for (const e of edges.slice().sort((a, b) => (outgoing ? byPath(a.to, b.to) : byPath(a.from, b.from)))) {
      const other = outgoing ? e.to : e.from;
      const tags = [];
      if (e.data.kind === "added") {
        tags.push("new import");
      }
      if (e.data.kind === "broken") {
        tags.push("file deleted");
      }
      if (e.data.typeOnly) {
        tags.push("types only");
      }
      const li = el(
        "li",
        {},
        el("button", { class: "link cf-d-file", type: "button", title: `Select ${other.id}` }, splitPath(other.id).name),
        el("span", { class: "muted" }, ` ${splitPath(other.id).dir}`),
        tags.length ? el("span", { class: "cf-tag" }, tags.join(", ")) : null,
        e.data.names.length ? el("div", { class: "cf-d-uses muted" }, `${outgoing ? "imports" : "imports"} ${e.data.names.join(", ")}`) : null,
        e.data.impact.length ? el("div", { class: "cf-d-impact" }, `uses changed: ${e.data.impact.join(", ")}`) : null,
      );
      /** @type {HTMLElement} */ (li.querySelector("button")).addEventListener("click", () => {
        select(other.id);
        centerOnSelected();
      });
      list.append(li);
    }
    return list;
  }

  /** @param {any} n */
  function diffSection(n) {
    const key = `${model.key}|${n.id}`;
    const body = el("div", { class: "cf-diff" });
    const d = detailCache.get(key);
    if (!n.canDiff) {
      body.append(el("p", { class: "muted cf-d-note" }, "This file was too large to store, so its diff is not available."));
    } else if (!d) {
      body.append(el("p", { class: "muted cf-d-note" }, "Loading the diff…"));
    } else if (d.error) {
      body.append(el("div", { class: "banner error", role: "alert" }, icon("warning"), el("div", { class: "banner-text" }, d.error)));
    } else if (d.note && !d.hunks.length) {
      body.append(el("p", { class: "muted cf-d-note" }, d.note));
    } else {
      for (const h of d.hunks) {
        body.append(el("div", { class: "dh" }, `@@ −${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`));
        let o = h.oldStart;
        let nn = h.newStart;
        for (const l of h.lines) {
          const cls = l.t === "+" ? "add" : l.t === "-" ? "del" : "ctx";
          const oldNum = l.t === "+" ? "" : String(o);
          const newNum = l.t === "-" ? "" : String(nn);
          body.append(
            el(
              "div",
              { class: `dl ${cls}` },
              el("span", { class: "ln" }, oldNum),
              el("span", { class: "ln" }, newNum),
              el("span", { class: "sg" }, l.t === " " ? "" : l.t === "+" ? "+" : "−"),
              el("span", { class: "tx" }, l.s),
            ),
          );
          if (l.t !== "+") {
            o++;
          }
          if (l.t !== "-") {
            nn++;
          }
        }
      }
      if (d.truncated) {
        body.append(el("p", { class: "muted cf-d-note" }, "More changes follow. Use Open diff to see them all."));
      }
    }
    return section("Changes in this message", body);
  }

  function summaryPanel() {
    const box = el("div", { class: "cf-d-summary" });
    const shown = model.nodes.filter((/** @type {any} */ n) => n.role === "changed" && filters[n.status] && (!query || nodeMatches(n, query)));
    box.append(
      el("h2", { class: "cf-d-h" }, `Changes in this message (${shown.length})`),
      el("p", { class: "muted cf-d-note" }, "Select a file to see what changed in it and what connects to it. Hover to trace its connections."),
    );
    if (shown.length) {
      box.append(changeList(shown));
    }
    // The changed symbols other files use the most.
    /** @type {{ id: string, s: any }[]} */
    const used = [];
    for (const n of model.nodes) {
      for (const s of n.symbols) {
        if (s.usedBy) {
          used.push({ id: n.id, s });
        }
      }
    }
    used.sort((a, b) => b.s.usedBy - a.s.usedBy);
    if (used.length) {
      const list = el("ul", { class: "cf-d-list" });
      for (const { id, s } of used.slice(0, 8)) {
        const b = el("button", { class: "link cf-d-file", type: "button" }, `${s.name}`);
        b.addEventListener("click", () => {
          select(id);
          centerOnSelected();
        });
        list.append(el("li", {}, el("span", { class: "cf-glyph" }, KIND_GLYPH[s.kind] || "•"), b, el("span", { class: "muted" }, ` ${splitPath(id).name} · used by ${s.usedBy}`)));
      }
      box.append(section("Most used changed code", list));
    }
    return box;
  }

  /**
   * The changed files as a list grouped by folder: a plain-text way to read
   * what the message did, and a way to pick a file without finding it on the graph.
   * @param {any[]} nodes
   */
  function changeList(nodes) {
    /** @type {Map<string, any[]>} */
    const groups = new Map();
    for (const n of nodes) {
      const dir = splitPath(n.id).dir || "(workspace root)";
      const list = groups.get(dir);
      if (list) {
        list.push(n);
      } else {
        groups.set(dir, [n]);
      }
    }
    const wrap = el("div", { class: "cf-sum" });
    for (const [dir, list] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      wrap.append(el("h3", { class: "cf-sum-dir", title: dir }, `${dir} (${list.length})`));
      const ul = el("ul", { class: "cf-sum-list" });
      for (const n of list.sort((a, b) => (a.id < b.id ? -1 : 1))) {
        const symbols = n.symbols.filter((/** @type {any} */ s) => s.name !== "(re-exports)");
        const names = symbols.slice(0, 3).map((/** @type {any} */ s) => `${SYMBOL_MARK[s.change]}${s.name}`).join(", ") + (symbols.length > 3 ? `, +${symbols.length - 3} more` : "");
        const importedBy = inCounts.get(n.id) || 0;
        const row = el(
          "button",
          { class: "cf-sum-row", type: "button", title: n.id },
          el("span", { class: `letter change-${n.status}` }, CHANGE_LETTER[n.status]),
          el("span", { class: "cf-sum-name" }, splitPath(n.id).name),
          n.added !== undefined ? el("span", { class: "cf-sum-delta" }, el("span", { class: "cf-add" }, `+${n.added}`), " ", el("span", { class: "cf-del" }, `−${n.removed}`)) : null,
          importedBy ? el("span", { class: "cf-in", title: `${importedBy} file${importedBy === 1 ? "" : "s"} in this graph import it` }, `← ${importedBy}`) : null,
          names ? el("span", { class: "cf-sum-syms muted" }, names) : null,
        );
        row.addEventListener("click", () => {
          select(n.id);
          centerOnSelected();
        });
        ul.append(el("li", {}, row));
      }
      wrap.append(ul);
    }
    return wrap;
  }

  /** @param {string} title @param {HTMLElement} body */
  function section(title, body) {
    return el("section", { class: "cf-d-sec" }, el("h3", { class: "cf-d-h" }, title), body);
  }

  // ---- Search ------------------------------------------------------------------------

  /** @type {GNode[]} */
  let matches = [];
  let matchAt = -1;

  function applySearch() {
    matches = [];
    matchAt = -1;
    for (const n of graph.nodes) {
      const hit = !!query && nodeMatches(n.data, query);
      n.el.classList.toggle("match", hit);
      n.el.classList.toggle("dim", !!query && !hit);
      if (hit) {
        matches.push(n);
      }
    }
    toolbar.count.textContent = query ? `${matches.length} match${matches.length === 1 ? "" : "es"}` : "";
  }

  /** @param {any} n @param {string} q */
  function nodeMatches(n, q) {
    if (n.id.toLowerCase().includes(q)) {
      return true;
    }
    return rowsOf(n).some((/** @type {any} */ r) => r.name.toLowerCase().includes(q));
  }

  /** @param {number} delta */
  function stepMatch(delta) {
    if (!matches.length) {
      return;
    }
    matchAt = (matchAt + delta + matches.length) % matches.length;
    select(matches[matchAt].id);
    centerOnSelected();
  }

  // ---- Zoom and pan ---------------------------------------------------------------------

  function applyView() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    toolbar.zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
    if (currentKey) {
      views.set(currentKey, { ...view });
    }
  }

  /** Below this the text of a file is unreadable, so fit-to-screen stops here. */
  const MIN_FIT_ZOOM = 0.5;

  function fitView() {
    const box = viewport.getBoundingClientRect();
    hint.hidden = true;
    if (!graph.nodes.length || !box.width || !box.height) {
      view = { zoom: 1, x: 0, y: 0 };
      applyView();
      return;
    }
    const fit = Math.min(box.width / graph.width, box.height / graph.height, 1.2);
    if (fit < MIN_FIT_ZOOM) {
      // Too many files to fit at a size you can read: start at the top-left
      // at a readable size and let the viewer scroll, instead of shrinking to dots.
      view = { zoom: MIN_FIT_ZOOM, x: 8, y: 8 };
      hint.textContent = `Wide graph, shown at ${Math.round(MIN_FIT_ZOOM * 100)}% so the text stays readable. ${expanded ? "" : "Press E for full screen, "}scroll to explore, or select a file to focus on it.`;
      hint.hidden = false;
    } else {
      const zoom = clamp(fit, MIN_ZOOM, MAX_ZOOM);
      view = { zoom, x: (box.width - graph.width * zoom) / 2, y: Math.max(0, (box.height - graph.height * zoom) / 2) };
    }
    applyView();
  }

  /** Full screen: hide everything but the toolbar and the graph. */
  function toggleExpanded() {
    expanded = !expanded;
    app.classList.toggle("cf-expanded", expanded);
    toolbar.expandButton.setAttribute("aria-pressed", String(expanded));
    toolbar.expandButton.title = expanded ? "Leave full screen (E or Esc)" : "Full screen: hide everything but the graph (E)";
    // The graph has a new size: fit it again once the layout has settled.
    requestAnimationFrame(() => fitView());
  }

  /** @param {number} factor @param {number} [cx] @param {number} [cy] */
  function zoomBy(factor, cx, cy) {
    const box = viewport.getBoundingClientRect();
    const px = cx === undefined ? box.width / 2 : cx;
    const py = cy === undefined ? box.height / 2 : cy;
    const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    const k = zoom / view.zoom;
    view = { zoom, x: px - (px - view.x) * k, y: py - (py - view.y) * k };
    applyView();
  }

  function centerOnSelected() {
    const n = selectedId ? graph.byId.get(selectedId) : undefined;
    if (!n) {
      return;
    }
    const box = viewport.getBoundingClientRect();
    view = { ...view, x: box.width / 2 - (n.x + n.w / 2) * view.zoom, y: box.height / 2 - (n.y + n.h / 2) * view.zoom };
    applyView();
  }

  viewport.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const box = viewport.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - box.left, e.clientY - box.top);
      } else {
        view = { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY };
        applyView();
      }
    },
    { passive: false },
  );

  /** @type {{ x: number, y: number, vx: number, vy: number, id: number } | null} */
  let drag = null;
  viewport.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || /** @type {HTMLElement} */ (e.target).closest(".cf-node")) {
      return;
    }
    drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, id: e.pointerId };
    viewport.setPointerCapture(e.pointerId);
    viewport.classList.add("panning");
  });
  viewport.addEventListener("pointermove", (e) => {
    if (drag && e.pointerId === drag.id) {
      view = { ...view, x: drag.vx + (e.clientX - drag.x), y: drag.vy + (e.clientY - drag.y) };
      applyView();
    }
  });
  const endDrag = (/** @type {PointerEvent} */ e) => {
    if (drag && e.pointerId === drag.id) {
      const moved = Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y);
      drag = null;
      viewport.classList.remove("panning");
      if (moved < 4 && selectedId) {
        select(null); // A click on the background clears the selection.
      }
    }
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);

  /** @param {KeyboardEvent} e */
  function onKeyDown(e) {
    const t = /** @type {HTMLElement} */ (e.target);
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT");
    if (e.key === "/" && !typing) {
      e.preventDefault();
      /** @type {HTMLInputElement} */ (document.getElementById("cf-search")).focus();
      return;
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    if (e.key === "+" || e.key === "=") {
      zoomBy(1.25);
    } else if (e.key === "-" || e.key === "_") {
      zoomBy(1 / 1.25);
    } else if (e.key === "f" || e.key === "F" || e.key === "0") {
      fitView();
    } else if (e.key === "e" || e.key === "E") {
      toggleExpanded();
    } else if (e.key === "Escape") {
      if (selectedId) {
        select(null);
      } else if (expanded) {
        toggleExpanded();
      }
    }
  }

  // ---- Helpers ---------------------------------------------------------------------------

  /** @param {number} v @param {number} lo @param {number} hi */
  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /** @param {string} p */
  function splitPath(p) {
    const i = p.lastIndexOf("/");
    return i === -1 ? { name: p, dir: "" } : { name: p.slice(i + 1), dir: p.slice(0, i) };
  }

  /** @param {string} p */
  function baseName(p) {
    return splitPath(p).name;
  }

  /** @param {string} agent */
  function agentName(agent) {
    return agent === "claude" ? "Claude Code" : agent === "codex" ? "Codex" : agent === "cursor" ? "Cursor" : "Manual";
  }

  /**
   * @param {string} name
   * @param {string} label
   * @param {() => void} onClick
   * @param {boolean} [disabled]
   */
  function iconButton(name, label, onClick, disabled) {
    const b = el("button", { class: "icon-button", type: "button", title: label, "aria-label": label }, icon(name));
    if (disabled) {
      b.setAttribute("disabled", "");
    }
    b.addEventListener("click", onClick);
    return b;
  }

  /** @param {string} name */
  function icon(name) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, ...args] of /** @type {any} */ (ICONS)[name] || ICONS.target) {
      const shape = document.createElementNS(SVG_NS, String(tag));
      if (tag === "circle") {
        shape.setAttribute("cx", String(args[0]));
        shape.setAttribute("cy", String(args[1]));
        shape.setAttribute("r", String(args[2]));
      } else {
        shape.setAttribute("d", String(args[0]));
      }
      svg.append(shape);
    }
    return svg;
  }

  /**
   * Create an element. Children may be nodes, strings (as text), or null.
   * @param {string} tag
   * @param {Record<string, string>} attrs
   * @param {...any} children
   * @returns {HTMLElement}
   */
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      node.setAttribute(name, value);
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) {
        continue;
      }
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }
})();
