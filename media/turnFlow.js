// Turn Flow webview. Renders one agent turn as a flowchart and replays it,
// or as a file map: the files it changed and the imports between them.
// The extension posts { type: "render", model } (see FlowModel in
// src/turnFlowPanel.ts) and, when asked, { type: "map", key, map } (see
// FileMap in src/fileMap.ts). This script only ever builds DOM nodes with
// textContent, never HTML strings, because the model carries transcript text.
// @ts-check
(function () {
  "use strict";

  // @ts-ignore — provided by the webview host.
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const SPEEDS = [0.5, 1, 2, 4];
  /** Steps that only look around are folded into one node when 3+ in a row. */
  const EXPLORE_KINDS = new Set(["read", "search"]);
  const EXPLORE_GROUP_MIN = 3;

  const KIND_LABEL = {
    read: "Read",
    search: "Search",
    edit: "Edit",
    write: "Write",
    delete: "Delete",
    command: "Run",
    agent: "Subagent",
    web: "Web",
    message: "Agent",
    other: "Tool",
    explore: "Explore",
    prompt: "You",
    result: "Result",
  };
  const STATUS_LABEL = {
    error: "failed",
    rejected: "rejected",
    interrupted: "interrupted",
    running: "running",
  };
  const CHANGE_LETTER = { created: "A", modified: "M", deleted: "D" };
  /** More files than this that use a changed file are grouped by folder. */
  const GROUP_AT = 20;
  /** More linked changed files than this are grouped by folder too. */
  const CHANGED_GROUP_AT = 60;
  /** Folder groups aim to stay under these counts (changed, other files). */
  const CHANGED_GROUPS_MAX = 40;
  const DEPENDENT_GROUPS_MAX = 30;
  /** Changed files without links listed before "Show all". */
  const UNLINKED_SHOWN = 60;
  /** A running turn's map is rebuilt at most this often. */
  const LIVE_MAP_MS = 4000;
  const NODE_W = 200;
  const NODE_H = 44;
  /** Height of the slot an edge takes in a column it passes through. */
  const WAYPOINT_H = 8;
  const GAP_X = 72;
  const GAP_Y = 12;
  const MAP_PAD = 16;
  const CHANGE_LABEL = { created: "Created", modified: "Modified", deleted: "Deleted" };

  /** 16×16 stroke icons: [tag, ...attrs] where path = d, circle = cx cy r. */
  const ICONS = {
    read: [["path", "M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"], ["circle", 8, 8, 2]],
    search: [["circle", 7, 7, 4.5], ["path", "M10.4 10.4 14 14"]],
    explore: [["path", "M3 2.5h6.5l3 3v8H3z"], ["path", "M9.5 2.5v3h3M5.5 8.5h5M5.5 11h3.5"]],
    edit: [["path", "M10.8 2.7l2.5 2.5L6 12.5H3.5V10z"], ["path", "M9.3 4.2l2.5 2.5"]],
    write: [["path", "M3.5 1.5h5.5l3 3v10h-8.5z"], ["path", "M7.75 7.5v4.5M5.5 9.75h4.5"]],
    delete: [["path", "M2.5 4.5h11M6.5 4.5V2.5h3v2M4 4.5l.8 9.5h6.4l.8-9.5"]],
    command: [["path", "M2.5 4l4 4-4 4M8 12.5h5.5"]],
    agent: [["circle", 8, 8, 2.5], ["path", "M8 1.5v3.5M8 11v3.5M1.5 8H5M11 8h3.5"]],
    web: [["circle", 8, 8, 6.5], ["path", "M1.5 8h13M8 1.5c2.3 2.2 2.3 10.8 0 13M8 1.5c-2.3 2.2-2.3 10.8 0 13"]],
    message: [["path", "M2.5 3h11v7.5H8L4.5 13.5v-3h-2z"]],
    other: [["circle", 8, 8, 5.5], ["circle", 8, 8, 1.5]],
    prompt: [["circle", 8, 5, 2.75], ["path", "M2.75 14.25c.6-3.1 2.6-4.75 5.25-4.75s4.65 1.65 5.25 4.75"]],
    result: [["path", "M3 8.5l3.2 3.2L13 4.8"]],
    running: [["path", "M8 1.75a6.25 6.25 0 1 1-6.25 6.25"]],
    warning: [["path", "M8 1.75l6.5 12H1.5z"], ["path", "M8 6.25v3.5M8 11.75v.25"]],
    play: [["path", "M4.5 2.75v10.5L13 8z"]],
    pause: [["path", "M5 3v10M11 3v10"]],
    prev: [["path", "M10 3L5 8l5 5"]],
    next: [["path", "M6 3l5 5-5 5"]],
    stepBack: [["path", "M4 3v10M12.5 3L7 8l5.5 5z"]],
    stepForward: [["path", "M12 3v10M3.5 3L9 8l-5.5 5z"]],
    link: [["path", "M9.5 2.5h4v4M13.5 2.5 8 8M12 9.5V13.5H2.5V4H6.5"]],
    flow: [["circle", 3.5, 3.5, 1.75], ["circle", 12.5, 8, 1.75], ["circle", 3.5, 12.5, 1.75], ["path", "M5 4.5l6 2.8M5 11.5l6-2.8"]],
  };

  /** @type {any} */
  let model = null;
  /** Display nodes in replay order (prompt first, result last). */
  /** @type {any[]} */
  let flat = [];
  /** pathKey → elements that reference the file (cards and file rows). */
  /** @type {Map<string, HTMLElement[]>} */
  let nodesByFile = new Map();
  /** @type {Map<string, HTMLElement>} */
  let fileRows = new Map();

  const saved = vscode.getState() || {};
  /** Which view of the turn is on screen: "steps" or "map". */
  let view = saved.view === "map" ? "map" : "steps";
  /** The latest file map from the extension: { key, map, error, json }. */
  /** @type {any} */
  let mapState = null;
  /** A map request is on its way to the extension. */
  let mapPending = false;
  let lastMapRequest = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let mapTimer;
  /** Folders the user expanded on the map, for the turn in expandedKey. */
  let expanded = new Set();
  let expandedKey = "";
  let showAllUnlinked = false;
  const replay = {
    active: false,
    playing: false,
    cursor: 0,
    speed: SPEEDS.includes(saved.speed) ? saved.speed : 1,
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    timer: undefined,
  };

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg && msg.type === "render") {
      render(msg.model);
    } else if (msg && msg.type === "map") {
      onMap(msg);
    }
  });
  document.addEventListener("keydown", onKeyDown);
  vscode.postMessage({ type: "ready" });

  // ---- Rendering --------------------------------------------------------------

  /** @param {any} next */
  function render(next) {
    const sameTurn = model && next && model.key === next.key;
    model = next;
    if (!sameTurn) {
      stopReplay();
    }
    nodesByFile = new Map();
    fileRows = new Map();
    if (!model) {
      app.replaceChildren(
        el("div", { class: "empty" }, "This turn is no longer available. The session or checkpoint may have been removed."),
      );
      return;
    }
    flat = [];
    const prompt = { type: "prompt", seq: 0 };
    flat.push(prompt);
    const roots = layout(model.steps, 0);
    const result = { type: "result", seq: flat.length };
    flat.push(result);

    const flowList = el("ol", { class: "flow", "aria-label": "Steps in this turn" });
    flowList.append(item(prompt));
    for (const node of roots) {
      flowList.append(item(node));
    }
    if (model.trace === "ok" && model.steps.length === 0) {
      flowList.append(el("li", { class: "item" }, el("div", { class: "node kind-note" }, el("div", { class: "note-card" }, "No tool calls recorded in this turn."))));
    }
    flowList.append(item(result));

    const mapScroll = saveMapScroll();
    app.replaceChildren(
      header(),
      ...banners(),
      tabs(),
      ...(view === "steps"
        ? [
            toolbar(),
            el(
              "div",
              { class: "main" },
              el("section", { class: "flow-wrap", "aria-label": "Flow" }, flowList),
              filesPanel(),
            ),
          ]
        : [el("section", { class: "map-view", id: "map-view", "aria-label": "File map" })]),
    );
    if (replay.active) {
      replay.cursor = Math.min(replay.cursor, flat.length - 1);
    }
    updatePromptToggle();
    applyReplay(false);
    if (view === "map") {
      renderMap();
      restoreMapScroll(mapScroll);
      requestMap();
    }
  }

  function tabs() {
    const bar = el("div", { class: "tabs", role: "tablist", "aria-label": "View" });
    for (const [id, label] of [["steps", "Steps"], ["map", "File map"]]) {
      const tab = el("button", { class: "tab", type: "button", role: "tab", "aria-selected": String(view === id) }, label);
      tab.addEventListener("click", () => setView(id));
      bar.append(tab);
    }
    return bar;
  }

  /** @param {string} next */
  function setView(next) {
    if (next === view || !model) {
      return;
    }
    view = next;
    vscode.setState({ ...(vscode.getState() || {}), view });
    if (view !== "steps") {
      replay.playing = false;
      clearTimeout(replay.timer);
    }
    render(model);
  }

  /** Offer "Show full message" only when the clamped prompt overflows. */
  function updatePromptToggle() {
    const prompt = app.querySelector(".prompt");
    const more = /** @type {HTMLElement | null} */ (app.querySelector(".more"));
    if (prompt && more && prompt.classList.contains("clamp")) {
      more.hidden = prompt.scrollHeight <= prompt.clientHeight + 1;
    }
  }
  window.addEventListener("resize", updatePromptToggle);

  /**
   * Turn steps into display nodes in replay order. Consecutive read/search
   * steps fold into one "explore" node; subagent steps nest under theirs.
   * @param {any[]} steps
   * @param {number} depth
   */
  function layout(steps, depth) {
    /** @type {any[]} */
    const out = [];
    let i = 0;
    while (i < steps.length) {
      let j = i;
      while (j < steps.length && EXPLORE_KINDS.has(steps[j].kind)) {
        j++;
      }
      if (j - i >= EXPLORE_GROUP_MIN) {
        const node = { type: "group", steps: steps.slice(i, j), seq: flat.length, depth };
        flat.push(node);
        out.push(node);
        i = j;
        continue;
      }
      const step = steps[i];
      /** @type {any} */
      const node = { type: "step", step, seq: flat.length, depth };
      flat.push(node);
      out.push(node);
      if (step.children && step.children.length) {
        node.children = layout(step.children, depth + 1);
      }
      i++;
    }
    return out;
  }

  function header() {
    const nav = el(
      "div",
      { class: "nav" },
      iconButton("prev", "Previous turn", () => vscode.postMessage({ type: "navigate", delta: -1 }), !model.hasPrev),
      el("span", { class: "position" }, model.position),
      iconButton("next", "Next turn", () => vscode.postMessage({ type: "navigate", delta: 1 }), !model.hasNext),
    );
    const badges = el(
      "div",
      { class: "badges" },
      el("span", { class: `agent agent-${model.agent}` }, agentName(model.agent)),
      model.live ? el("span", { class: "live" }, el("span", { class: "live-dot" }), "Live") : null,
      el("span", { class: "session", title: "Session" }, model.sessionTitle),
    );
    // Every file the agent read, including ones it then changed (the files
    // panel lists those under "Changed", not "Read only").
    const read = countFiles(model.steps, "read");
    const changed = model.changed.length;
    const toolSteps = countSteps(model.steps, (s) => s.kind !== "message");
    const stats = [
      `${toolSteps} step${toolSteps === 1 ? "" : "s"}`,
      `${read} file${read === 1 ? "" : "s"} read`,
      `${changed} file${changed === 1 ? "" : "s"} changed`,
    ];
    if (model.startedAt && model.endedAt && model.endedAt > model.startedAt) {
      stats.push(formatDuration(model.endedAt - model.startedAt));
    }
    stats.push(new Date(model.time).toLocaleString());

    const prompt = el("p", { class: "prompt clamp" }, model.prompt);
    const more = el("button", { class: "text-button more", type: "button" }, "Show full message");
    more.addEventListener("click", () => {
      const clamped = prompt.classList.toggle("clamp");
      more.textContent = clamped ? "Show full message" : "Show less";
    });

    const actions = el("div", { class: "head-actions" });
    const changeFlow = el(
      "button",
      { class: "button secondary", type: "button", title: "See how this message's changes connect to each other and to the rest of the code" },
      icon("flow"),
      "View Change Flow",
    );
    changeFlow.addEventListener("click", () => vscode.postMessage({ type: "changeFlow" }));
    actions.append(changeFlow);
    if (model.hasSource) {
      const open = el("button", { class: "text-button", type: "button" }, icon("link"), "Open original message");
      open.addEventListener("click", () => vscode.postMessage({ type: "openSource" }));
      actions.append(open);
    }
    return el(
      "header",
      { class: "head" },
      el("div", { class: "head-top" }, nav, badges),
      prompt,
      more,
      el("div", { class: "stats" }, stats.join(" · ")),
      // Tokens the turn consumed; hover for the breakdown.
      model.usage ? el("div", { class: "stats usage", title: model.usageDetail || "" }, model.usage) : null,
      actions,
    );
  }

  function banners() {
    const out = [];
    const unexplained = model.changed.filter((/** @type {any} */ f) => f.explained === false);
    if (unexplained.length) {
      const list = el("ul", { class: "banner-files" });
      for (const f of unexplained) {
        list.append(el("li", {}, fileButton(f.path, f, "code")));
      }
      out.push(
        el(
          "div",
          { class: "banner warn", role: "status" },
          icon("warning"),
          el(
            "div",
            {},
            el("strong", {}, `${unexplained.length} file${unexplained.length === 1 ? "" : "s"} changed without a matching agent edit`),
            el("div", { class: "banner-text" }, "No recorded agent step wrote these. They may have been changed by a shell command, a formatter or build step, another tool, or by you."),
            list,
          ),
        ),
      );
    }
    if (model.trace === "none") {
      out.push(infoBanner("No agent transcript is linked to this turn (a manual checkpoint, or changes made before the first message). Showing the files it changed."));
    } else if (model.trace === "unavailable") {
      out.push(infoBanner("The agent transcript for this turn could not be read. It may have been deleted, moved, or rewritten. Showing the files it changed."));
    } else if (model.truncated) {
      out.push(infoBanner("This turn is very long; only its first steps are shown, and unattributed changes are not checked."));
    } else if (model.live) {
      out.push(infoBanner("This turn is still running. The flow updates as the agent works; unattributed changes are checked once the turn ends."));
    }
    return out;
  }

  /** @param {string} text */
  function infoBanner(text) {
    return el("div", { class: "banner info", role: "note" }, el("div", { class: "banner-text" }, text));
  }

  function toolbar() {
    const total = flat.length - 1;
    const play = el("button", { class: "button primary", type: "button", id: "play" });
    play.addEventListener("click", togglePlay);
    const back = iconButton("stepBack", "Previous step (←)", () => step(-1));
    const forward = iconButton("stepForward", "Next step (→)", () => step(1));
    const speeds = el("div", { class: "speeds", role: "group", "aria-label": "Replay speed" });
    for (const s of SPEEDS) {
      const b = el("button", { class: "speed", type: "button", "aria-pressed": String(s === replay.speed) }, `${s}×`);
      b.addEventListener("click", () => {
        replay.speed = s;
        vscode.setState({ ...(vscode.getState() || {}), speed: s });
        for (const other of speeds.children) {
          other.setAttribute("aria-pressed", String(other === b));
        }
        if (replay.playing) {
          scheduleNext();
        }
      });
      speeds.append(b);
    }
    const scrub = /** @type {HTMLInputElement} */ (
      el("input", { type: "range", min: "0", max: String(total), step: "1", id: "scrub", "aria-label": "Replay position" })
    );
    scrub.addEventListener("input", () => {
      replay.active = true;
      replay.playing = false;
      clearTimeout(replay.timer);
      replay.cursor = Number(scrub.value);
      applyReplay(true);
    });
    const showAll = el("button", { class: "button secondary", type: "button", id: "show-all" }, "Show all");
    showAll.addEventListener("click", () => {
      stopReplay();
      applyReplay(false);
    });
    return el(
      "div",
      { class: "toolbar", role: "toolbar", "aria-label": "Replay" },
      play,
      back,
      forward,
      speeds,
      scrub,
      el("span", { class: "progress", id: "progress" }),
      showAll,
    );
  }

  /** @param {any} node */
  function item(node) {
    const li = el("li", { class: "item" });
    li.append(card(node));
    if (node.children && node.children.length) {
      const lane = el("ol", { class: "lane", "aria-label": "Subagent steps" });
      for (const child of node.children) {
        lane.append(item(child));
      }
      li.append(lane);
    }
    return li;
  }

  /** @param {any} node */
  function card(node) {
    if (node.type === "prompt") {
      return nodeShell(node, "prompt", "ok", [
        el("div", { class: "card-title" }, el("span", { class: "kind" }, KIND_LABEL.prompt), el("span", { class: "title" }, model.label)),
      ], model.startedAt);
    }
    if (node.type === "result") {
      return resultCard(node);
    }
    if (node.type === "group") {
      return groupCard(node);
    }
    return stepCard(node);
  }

  /** @param {any} node */
  function stepCard(node) {
    const s = node.step;
    const body = [];
    const titleText = s.kind === "message" ? s.detail || s.title : s.title;
    const primary = primaryFile(s);
    const title = primary
      ? fileButton(primary.path, primary, "title")
      : el("span", { class: s.kind === "message" ? "title message-text" : "title" }, titleText);
    if (!primary) {
      title.setAttribute("title", s.detail || s.title);
    }
    if (s.kind === "message") {
      title.addEventListener("click", () => title.classList.toggle("expanded"));
    }
    body.push(el("div", { class: "card-title" }, el("span", { class: "kind" }, KIND_LABEL[s.kind] || s.tool), title));

    const meta = [];
    if (s.note) {
      meta.push(el("span", { class: "note" }, s.note));
    }
    if (s.added !== undefined || s.removed !== undefined) {
      meta.push(delta(s.added, s.removed));
    }
    if (STATUS_LABEL[s.status]) {
      meta.push(el("span", { class: `status status-${s.status}` }, STATUS_LABEL[s.status]));
    }
    if (s.userModified) {
      meta.push(el("span", { class: "status status-user" }, "edited by you"));
    }
    if (s.children && s.children.length) {
      meta.push(el("span", { class: "note" }, `${countSteps(s.children, () => true)} subagent steps`));
    }
    const extraFiles = s.files.filter((/** @type {any} */ f) => f !== primary);
    if (meta.length || extraFiles.length) {
      const metaRow = el("div", { class: "meta" }, ...meta);
      for (const f of extraFiles) {
        metaRow.append(fileChip(f));
      }
      body.push(metaRow);
    }
    if (s.detail && s.kind !== "message" && s.detail !== s.title) {
      body.push(
        el("details", { class: "detail" }, el("summary", {}, s.kind === "agent" ? "Prompt" : "Full command"), el("pre", {}, s.detail)),
      );
    }
    const shell = nodeShell(node, s.kind, s.status, body, s.timestamp);
    registerFiles(shell, s.files);
    return shell;
  }

  /** @param {any} node */
  function groupCard(node) {
    const files = [];
    const searches = [];
    for (const s of node.steps) {
      if (s.files.length) {
        files.push(...s.files);
      } else {
        searches.push(s.title);
      }
    }
    const parts = [];
    if (files.length) {
      parts.push(`read ${files.length} file${files.length === 1 ? "" : "s"}`);
    }
    if (searches.length) {
      parts.push(`searched ${searches.length} time${searches.length === 1 ? "" : "s"}`);
    }
    const summary = parts.join(", ");
    const chips = el("div", { class: "meta" });
    for (const f of files) {
      chips.append(fileChip(f));
    }
    for (const q of searches) {
      chips.append(el("span", { class: "chip chip-search", title: q }, q));
    }
    const failed = node.steps.some((/** @type {any} */ s) => s.status === "error");
    const shell = nodeShell(
      node,
      "explore",
      failed ? "error" : "ok",
      [el("div", { class: "card-title" }, el("span", { class: "kind" }, KIND_LABEL.explore), el("span", { class: "title" }, summary.charAt(0).toUpperCase() + summary.slice(1))), chips],
      node.steps[0].timestamp,
    );
    registerFiles(shell, files);
    return shell;
  }

  /** @param {any} node */
  function resultCard(node) {
    const body = [];
    if (model.live) {
      body.push(el("div", { class: "card-title" }, el("span", { class: "kind" }, "Now"), el("span", { class: "title" }, "Agent is working…")));
    } else {
      const n = model.changed.length;
      body.push(
        el(
          "div",
          { class: "card-title" },
          el("span", { class: "kind" }, KIND_LABEL.result),
          el("span", { class: "title" }, n ? `${n} file${n === 1 ? "" : "s"} changed` : "No file changes"),
        ),
      );
    }
    if (model.changed.length) {
      const chips = el("div", { class: "meta" });
      for (const f of model.changed) {
        chips.append(fileChip({ path: f.path, access: "write", inWorkspace: true, change: f.status }, f));
      }
      body.push(chips);
    }
    const shell = nodeShell(node, model.live ? "running" : "result", model.live ? "running" : "ok", body, model.endedAt);
    registerFiles(shell, model.changed.map((/** @type {any} */ f) => ({ path: f.path, access: "write" })));
    return shell;
  }

  /**
   * @param {any} node
   * @param {string} kind
   * @param {string} status
   * @param {any[]} body
   * @param {number | undefined} timestamp
   */
  function nodeShell(node, kind, status, body, timestamp) {
    const iconName = status === "running" ? "running" : kind in ICONS ? kind : "other";
    const time = relativeTime(timestamp);
    return el(
      "div",
      { class: `node kind-${kind} status-${status}`, "data-seq": String(node.seq) },
      el(
        "div",
        { class: "card" },
        el("span", { class: "badge", "aria-hidden": "true" }, icon(iconName)),
        el("div", { class: "card-body" }, ...body),
        time ? el("span", { class: "time", title: timestamp ? new Date(timestamp).toLocaleTimeString() : "" }, time) : null,
      ),
    );
  }

  function filesPanel() {
    const sections = [];
    if (model.changed.length) {
      const list = el("ul", { class: "file-list" });
      for (const f of model.changed) {
        list.append(fileRow(f, "write"));
      }
      sections.push(el("section", {}, el("h2", {}, "Changed", el("span", { class: "count" }, String(model.changed.length))), list));
    }
    if (model.read.length) {
      const list = el("ul", { class: "file-list" });
      for (const f of model.read) {
        list.append(fileRow(f, "read"));
      }
      sections.push(el("section", {}, el("h2", {}, "Read only", el("span", { class: "count" }, String(model.read.length))), list));
    }
    if (!sections.length) {
      sections.push(el("p", { class: "muted" }, model.live ? "No files touched yet." : "No files were touched in this turn."));
    }
    return el("aside", { class: "files", "aria-label": "Files" }, ...sections);
  }

  /**
   * @param {any} f
   * @param {"read" | "write"} access
   */
  function fileRow(f, access) {
    const key = pathKey(f.path);
    const { name, dir } = splitPath(f.path);
    const button = el(
      "button",
      { class: "file-row", type: "button", title: fileTitle(f) },
      f.status
        ? el("span", { class: `letter change-${f.status}` }, CHANGE_LETTER[f.status])
        : el("span", { class: "letter change-read" }, "R"),
      el("span", { class: "file-name" }, name),
      el("span", { class: "file-dir" }, dir),
      f.added !== undefined ? delta(f.added, f.removed) : null,
      f.explained === false ? el("span", { class: "flag", title: "Changed without a matching agent edit" }, icon("warning")) : null,
    );
    button.addEventListener("click", () => openPath(f.path, f));
    button.addEventListener("mouseenter", () => highlightFile(key, true));
    button.addEventListener("mouseleave", () => highlightFile(key, false));
    button.addEventListener("focus", () => highlightFile(key, true));
    button.addEventListener("blur", () => highlightFile(key, false));
    const li = el("li", { class: `file access-${access}${f.explained === false ? " unexplained" : ""}${f.inWorkspace ? "" : " outside"}` }, button);
    fileRows.set(key, li);
    return li;
  }

  /**
   * A clickable file reference inside a card.
   * @param {any} f step file
   * @param {any} [changedEntry] the turn's change entry for this file, if any
   */
  function fileChip(f, changedEntry) {
    const changed = changedEntry || changedFile(f.path);
    const outcome = f.access === "write" ? writeOutcome(f, changed) : "";
    const label = splitPath(f.path).name;
    const chip = fileButton(f.path, changed || f, `chip chip-${f.access}${outcome ? ` outcome-${outcome}` : ""}`);
    chip.textContent = "";
    if (f.access === "write" && f.change) {
      chip.append(el("span", { class: `letter change-${f.change}` }, CHANGE_LETTER[f.change]));
    }
    chip.append(label);
    chip.setAttribute("title", `${f.path}${outcomeText(outcome)}`);
    return chip;
  }

  /**
   * @param {string} path
   * @param {any} entry changed file entry or step file
   * @param {string} className
   */
  function fileButton(path, entry, className) {
    const b = el("button", { class: `link ${className}`, type: "button", title: path }, path);
    b.addEventListener("click", (event) => {
      event.stopPropagation();
      openPath(path, entry);
    });
    return b;
  }

  /**
   * Changed files open their diff for this turn; everything else opens.
   * @param {string} path
   * @param {any} entry
   */
  function openPath(path, entry) {
    const changed = changedFile(path);
    if (changed && changed.canDiff) {
      vscode.postMessage({ type: "openDiff", path: changed.path });
    } else if (!entry || entry.status !== "deleted") {
      vscode.postMessage({ type: "openFile", path });
    }
  }

  // ---- File map -----------------------------------------------------------------

  /** Ask the extension for the shown turn's map; a running turn's is refreshed. */
  function requestMap() {
    if (!model || view !== "map" || !model.changed.length || mapPending) {
      return;
    }
    const have = mapState && mapState.key === model.key;
    if (have && !model.live) {
      return;
    }
    clearTimeout(mapTimer);
    const wait = have ? Math.max(0, lastMapRequest + LIVE_MAP_MS - Date.now()) : 0;
    mapTimer = setTimeout(() => {
      mapTimer = undefined;
      if (!model || view !== "map" || mapPending) {
        return;
      }
      mapPending = true;
      lastMapRequest = Date.now();
      vscode.postMessage({ type: "map" });
    }, wait);
  }

  /** @param {any} msg */
  function onMap(msg) {
    mapPending = false;
    if (!model || msg.key !== model.key) {
      requestMap(); // Built for a turn no longer shown.
      return;
    }
    const json = JSON.stringify(msg.map || null) + (msg.error || "");
    const same = mapState && mapState.key === msg.key && mapState.json === json;
    mapState = { key: msg.key, map: msg.map || null, error: msg.error || null, json };
    if (view === "map" && !same) {
      const scroll = saveMapScroll();
      renderMap();
      restoreMapScroll(scroll);
    }
  }

  function saveMapScroll() {
    const scroller = app.querySelector(".map-scroll");
    return scroller ? { left: scroller.scrollLeft, top: scroller.scrollTop } : null;
  }

  /** @param {{ left: number, top: number } | null} scroll */
  function restoreMapScroll(scroll) {
    const scroller = app.querySelector(".map-scroll");
    if (scroller && scroll) {
      scroller.scrollLeft = scroll.left;
      scroller.scrollTop = scroll.top;
    }
  }

  function renderMap() {
    const host = app.querySelector("#map-view");
    if (!host || !model) {
      return;
    }
    if (expandedKey !== model.key) {
      expanded = new Set();
      expandedKey = model.key;
      showAllUnlinked = false;
    }
    host.replaceChildren(...mapContent());
  }

  function mapContent() {
    if (!model.changed.length) {
      return [
        el("p", { class: "muted" }, model.live ? "No files changed yet. The map fills in as the agent changes files." : "This turn changed no files, so there is nothing to map."),
      ];
    }
    if (!mapState || mapState.key !== model.key) {
      return [el("p", { class: "muted" }, "Reading imports…")];
    }
    if (mapState.error) {
      return [
        el(
          "div",
          { class: "banner error", role: "alert" },
          icon("warning"),
          el("div", {}, el("strong", {}, "Could not build the file map"), el("div", { class: "banner-text" }, mapState.error)),
        ),
      ];
    }
    const m = mapState.map;
    if (m.unavailable) {
      return [infoBanner(m.unavailable)];
    }
    const graph = mapGraph(m);
    const out = [mapSummary(m)];
    const broken = new Set(m.edges.filter((/** @type {any} */ e) => e.kind === "broken").map((/** @type {any} */ e) => e.from));
    if (broken.size) {
      out.push(
        el(
          "div",
          { class: "banner warn", role: "status" },
          icon("warning"),
          el(
            "div",
            {},
            el("strong", {}, `${plural(broken.size, "file")} still import${broken.size === 1 ? "s" : ""} a file this turn deleted`),
            el("div", { class: "banner-text" }, "Shown as red dashed arrows. Hover a file to see which import."),
          ),
        ),
      );
    }
    out.push(mapLegend(graph));
    if (graph.nodes.length) {
      out.push(drawMap(graph));
    } else {
      out.push(el("p", { class: "muted" }, "None of the changed files import each other, and no other file imports them."));
    }
    if (graph.unlinked.length) {
      out.push(unlinkedList(graph.unlinked, graph.nodes.length > 0));
    }
    out.push(mapNotes(m));
    return out;
  }

  /**
   * Display nodes and edges. Changed files with no import on the map are
   * listed apart. When there are many files, they are grouped by folder
   * (changed files and the files that use them separately), at the deepest
   * folder level that keeps the number of groups readable; the user can
   * expand a folder.
   * @param {any} m
   */
  function mapGraph(m) {
    const linked = new Set();
    for (const e of m.edges) {
      linked.add(e.from);
      linked.add(e.to);
    }
    /** @type {any[]} */
    const unlinked = [];
    /** @type {any[]} */
    const changed = [];
    /** @type {any[]} */
    const dependents = [];
    for (const f of m.nodes) {
      if (f.role === "dependent") {
        dependents.push(f);
      } else if (linked.has(f.path)) {
        changed.push(f);
      } else {
        unlinked.push(f);
      }
    }
    /** @type {any[]} */
    const nodes = [];
    /** @type {Map<string, any>} file path → display node */
    const byPath = new Map();
    /**
     * @param {any[]} files
     * @param {"changed" | "dependent"} role
     * @param {number | undefined} maxGroups undefined = no grouping
     */
    const addFiles = (files, role, maxGroups) => {
      const folderOf = maxGroups === undefined ? null : folderKeyer(files.map((f) => f.path), maxGroups);
      /** @type {Map<string, any[]>} */
      const folders = new Map();
      for (const f of files) {
        const key = folderOf ? folderOf(f.path) : f.path;
        const list = folders.get(key) || [];
        list.push(f);
        folders.set(key, list);
      }
      for (const [folder, members] of folders) {
        const id = `${role}:${folder}`;
        if (folderOf && members.length > 1 && !expanded.has(id)) {
          const node = { id, type: "group", role, folder, members };
          nodes.push(node);
          for (const f of members) {
            byPath.set(f.path, node);
          }
          continue;
        }
        for (const f of members) {
          const node = { id: f.path, type: role, file: f };
          nodes.push(node);
          byPath.set(f.path, node);
        }
      }
    };
    addFiles(changed, "changed", changed.length > CHANGED_GROUP_AT ? CHANGED_GROUPS_MAX : undefined);
    addFiles(dependents, "dependent", dependents.length > GROUP_AT ? DEPENDENT_GROUPS_MAX : undefined);
    const weight = { import: 1, added: 2, broken: 3 };
    /** @type {Map<string, any>} */
    const edges = new Map();
    for (const e of m.edges) {
      const from = byPath.get(e.from);
      const to = byPath.get(e.to);
      if (!from || !to || from === to) {
        continue;
      }
      const id = `${from.id}\u0000${to.id}`;
      const prev = edges.get(id);
      if (!prev) {
        edges.set(id, { from, to, kind: e.kind });
      } else if (weight[e.kind] > weight[prev.kind]) {
        prev.kind = e.kind;
      }
    }
    return { nodes, edges: [...edges.values()], unlinked };
  }

  /**
   * Folder key for each path: the deepest folder level at which the paths
   * fall into at most `maxGroups` folders (at least the top level).
   * @param {string[]} paths
   * @param {number} maxGroups
   * @returns {(path: string) => string}
   */
  function folderKeyer(paths, maxGroups) {
    /** @param {string} p */
    const parts = (p) => splitPath(p).dir.split("/").filter(Boolean);
    const deepest = Math.max(1, ...paths.map((p) => parts(p).length));
    let depth = 1;
    for (let d = 2; d <= deepest; d++) {
      if (new Set(paths.map((p) => parts(p).slice(0, d).join("/"))).size > maxGroups) {
        break;
      }
      depth = d;
    }
    return (p) => parts(p).slice(0, depth).join("/");
  }

  /**
   * Place nodes in columns, importers left of what they import: a node's
   * column is set by the longest import chain below it. Edges that close a
   * cycle are drawn but not used for columns. An edge that skips columns
   * gets a waypoint in each column it crosses, so it runs between nodes
   * rather than behind them. Rows are ordered by barycenter sweeps to cut
   * crossings.
   * @param {any} graph
   */
  function layoutMap(graph) {
    /** @type {Map<any, any[]>} */
    const out = new Map(graph.nodes.map((/** @type {any} */ n) => [n, []]));
    for (const e of graph.edges) {
      out.get(e.from)?.push(e);
    }
    const state = new Map();
    const back = new Set();
    /** @param {any} n */
    const visit = (n) => {
      state.set(n, 1);
      for (const e of out.get(n) || []) {
        const s = state.get(e.to);
        if (s === 1) {
          back.add(e);
        } else if (!s) {
          visit(e.to);
        }
      }
      state.set(n, 2);
    };
    for (const n of graph.nodes) {
      if (!state.has(n)) {
        visit(n);
      }
    }
    const depth = new Map();
    /** @param {any} n @returns {number} */
    const depthOf = (n) => {
      let d = depth.get(n);
      if (d !== undefined) {
        return d;
      }
      d = 0;
      for (const e of out.get(n) || []) {
        if (!back.has(e)) {
          d = Math.max(d, depthOf(e.to) + 1);
        }
      }
      depth.set(n, d);
      return d;
    };
    let maxDepth = 0;
    for (const n of graph.nodes) {
      maxDepth = Math.max(maxDepth, depthOf(n));
    }
    /** @type {any[][]} */
    const columns = Array.from({ length: maxDepth + 1 }, () => []);
    for (const n of graph.nodes) {
      n.col = maxDepth - depthOf(n);
      columns[n.col].push(n);
    }
    /** @type {Map<any, any[]>} */
    const near = new Map(graph.nodes.map((/** @type {any} */ n) => [n, []]));
    /** @param {any} a @param {any} b */
    const link = (a, b) => {
      near.get(a)?.push(b);
      near.get(b)?.push(a);
    };
    for (const e of graph.edges) {
      e.via = [];
      let prev = e.from;
      for (let c = e.from.col + 1; c < e.to.col; c++) {
        const waypoint = { type: "waypoint", col: c, key: `${e.from.id}\u0000${e.to.id}` };
        near.set(waypoint, []);
        columns[c].push(waypoint);
        e.via.push(waypoint);
        link(prev, waypoint);
        prev = waypoint;
      }
      link(prev, e.to);
    }
    /** @param {any} n */
    const sortKey = (n) =>
      n.type === "waypoint"
        ? `2${n.key}`
        : (n.type === "changed" || n.role === "changed" ? "0" : "1") + (n.file ? n.file.path : `${n.folder}/`);
    for (const col of columns) {
      col.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
    }
    const pos = new Map();
    /** @param {any[]} col */
    const place = (col) => col.forEach((n, i) => pos.set(n, i - (col.length - 1) / 2));
    columns.forEach(place);
    for (let sweep = 0; sweep < 8; sweep++) {
      for (const col of sweep % 2 === 0 ? columns : [...columns].reverse()) {
        const bary = new Map();
        for (const n of col) {
          const others = (near.get(n) || []).filter((m) => m.col !== n.col);
          bary.set(n, others.length ? others.reduce((sum, m) => sum + pos.get(m), 0) / others.length : pos.get(n));
        }
        col.sort((a, b) => bary.get(a) - bary.get(b));
        place(col);
      }
    }
    /** @param {any} n */
    const heightOf = (n) => (n.type === "waypoint" ? WAYPOINT_H : NODE_H);
    /** @param {any[]} col */
    const columnHeight = (col) => col.reduce((h, n) => h + heightOf(n), 0) + Math.max(0, col.length - 1) * GAP_Y;
    const tallest = Math.max(...columns.map(columnHeight));
    // Short maps are centered; a tall one is top-aligned so it does not open on empty space.
    const center = tallest <= 640;
    for (const col of columns) {
      let y = MAP_PAD + (center ? (tallest - columnHeight(col)) / 2 : 0);
      for (const n of col) {
        n.x = MAP_PAD + n.col * (NODE_W + GAP_X);
        n.y = y;
        y += heightOf(n) + GAP_Y;
      }
    }
    // Spread the ends of edges along a node's side, in the order of where they come from or go.
    /** @type {Map<any, any[]>} */
    const ins = new Map();
    /** @type {Map<any, any[]>} */
    const outs = new Map();
    for (const e of graph.edges) {
      if (e.to.col > e.from.col) {
        (outs.get(e.from) || outs.set(e.from, []).get(e.from)).push(e);
        (ins.get(e.to) || ins.set(e.to, []).get(e.to)).push(e);
      }
    }
    /**
     * @param {Map<any, any[]>} sides
     * @param {string} end
     * @param {(e: any) => any} toward
     */
    const spread = (sides, end, toward) => {
      for (const list of sides.values()) {
        list.sort((a, b) => toward(a).y - toward(b).y);
        const step = list.length > 1 ? Math.min(8, (NODE_H * 0.6) / (list.length - 1)) : 0;
        list.forEach((e, i) => {
          e[end] = (i - (list.length - 1) / 2) * step;
        });
      }
    };
    spread(outs, "fromOffset", (e) => e.via[0] || e.to);
    spread(ins, "toOffset", (e) => e.via[e.via.length - 1] || e.from);
    const loops = graph.edges.some((/** @type {any} */ e) => e.to.col === e.from.col);
    return {
      width: MAP_PAD * 2 + columns.length * NODE_W + (columns.length - 1) * GAP_X + (loops ? 48 : 0),
      height: MAP_PAD * 2 + tallest,
    };
  }

  /** @param {any} e */
  function edgeGeometry(e) {
    const a = e.from;
    const b = e.to;
    const ay = a.y + NODE_H / 2 + (e.fromOffset || 0);
    const by = b.y + NODE_H / 2 + (e.toOffset || 0);
    if (b.col > a.col) {
      let x = a.x + NODE_W;
      let y = ay;
      let d = `M${x},${y}`;
      /** @param {number} x2 @param {number} y2 */
      const curveTo = (x2, y2) => {
        const dx = Math.max(24, (x2 - x) / 2);
        d += ` C${x + dx},${y} ${x2 - dx},${y2} ${x2},${y2}`;
        x = x2;
        y = y2;
      };
      for (const w of e.via) {
        curveTo(w.x, w.y + WAYPOINT_H / 2);
        x = w.x + NODE_W;
        d += ` L${x},${y}`;
      }
      curveTo(b.x, by);
      return { d, end: [b.x, by], dir: 1 };
    }
    if (b.col < a.col) {
      // Part of an import cycle: leave from the left, enter from the right.
      const x1 = a.x;
      const x2 = b.x + NODE_W;
      const dx = Math.max(30, (x1 - x2) / 2);
      return { d: `M${x1},${ay} C${x1 - dx},${ay} ${x2 + dx},${by} ${x2},${by}`, end: [x2, by], dir: -1 };
    }
    const x = a.x + NODE_W;
    const bulge = 30 + Math.min(60, Math.abs(by - ay) / 4);
    return { d: `M${x},${ay} C${x + bulge},${ay} ${x + bulge},${by} ${x},${by}`, end: [x, by], dir: -1 };
  }

  /** @param {any} graph */
  function drawMap(graph) {
    const { width, height } = layoutMap(graph);
    const canvas = el("div", { class: "map-canvas" });
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "map-edges");
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    svg.setAttribute("aria-hidden", "true");
    /** The drawn <g> of every edge, so hovering can restyle whole chains. */
    /** @type {Map<any, Element>} */
    const edgeEls = new Map();
    /** @type {Map<any, any[]>} */
    const outEdges = new Map(graph.nodes.map((/** @type {any} */ n) => [n, []]));
    /** @type {Map<any, any[]>} */
    const inEdges = new Map(graph.nodes.map((/** @type {any} */ n) => [n, []]));
    for (const e of graph.edges) {
      const geo = edgeGeometry(e);
      const g = document.createElementNS(ns, "g");
      g.setAttribute("class", `edge edge-${e.kind}`);
      const line = document.createElementNS(ns, "path");
      line.setAttribute("class", "line");
      line.setAttribute("d", geo.d);
      const [ex, ey] = geo.end;
      const head = document.createElementNS(ns, "path");
      head.setAttribute("class", "head");
      head.setAttribute("d", `M${ex - 7 * geo.dir},${ey - 4} L${ex},${ey} L${ex - 7 * geo.dir},${ey + 4} Z`);
      g.append(line, head);
      svg.append(g);
      edgeEls.set(e, g);
      outEdges.get(e.from)?.push(e);
      inEdges.get(e.to)?.push(e);
    }
    /**
     * Distance in edges from `start` to every node it reaches by following
     * `edges` (1 = direct). Import cycles are fine: each node is visited once.
     * @param {any} start
     * @param {Map<any, any[]>} edges
     * @param {(e: any) => any} next
     */
    const reach = (start, edges, next) => {
      /** @type {Map<any, number>} */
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
    };
    const HL_CLASSES = ["hl", "hl-self", "hl-down", "hl-up", "indirect"];
    /** Elements restyled by the current hover, to reset them cheaply. */
    /** @type {Element[]} */
    let lit = [];
    /**
     * @param {Element} elem
     * @param {...string} classes
     */
    const mark = (elem, ...classes) => {
      elem.classList.add("hl", ...classes);
      lit.push(elem);
    };
    const clearHighlight = () => {
      for (const elem of lit) {
        elem.classList.remove(...HL_CLASSES);
      }
      lit = [];
      canvas.classList.remove("focusing");
    };
    /**
     * Light up everything connected to `n`, direction by color: what it
     * imports (down, following arrows) and what imports it (up, against them).
     * Direct links are solid, links through other files are dotted.
     * @param {any} n
     */
    const highlight = (n) => {
      clearHighlight();
      const down = reach(n, outEdges, (e) => e.to);
      const up = reach(n, inEdges, (e) => e.from);
      canvas.classList.add("focusing");
      mark(n.el, "hl-self");
      for (const [other, d] of down) {
        if (other !== n) {
          mark(other.el, "hl-down", ...(d > 1 ? ["indirect"] : []));
        }
      }
      for (const [other, d] of up) {
        // In an import cycle a file is on both sides: the nearer side wins.
        const dd = down.get(other);
        if (other !== n && (dd === undefined || d < dd)) {
          other.el.classList.remove("hl-down");
          other.el.classList.toggle("indirect", d > 1);
          mark(other.el, "hl-up");
        }
      }
      for (const [e, g] of edgeEls) {
        if (down.has(e.from)) {
          mark(g, "hl-down", ...(e.from !== n ? ["indirect"] : []));
        } else if (up.has(e.to)) {
          mark(g, "hl-up", ...(e.to !== n ? ["indirect"] : []));
        }
      }
    };
    canvas.append(svg);
    for (const n of graph.nodes) {
      const node = mapNode(n, graph);
      node.style.left = `${n.x}px`;
      node.style.top = `${n.y}px`;
      node.style.width = `${NODE_W}px`;
      node.style.height = `${NODE_H}px`;
      n.el = node;
      node.addEventListener("mouseenter", () => highlight(n));
      node.addEventListener("mouseleave", clearHighlight);
      node.addEventListener("focus", () => highlight(n));
      node.addEventListener("blur", clearHighlight);
      canvas.append(node);
    }
    return el("div", { class: "map-scroll" }, canvas);
  }

  /**
   * @param {any} n display node
   * @param {any} graph
   */
  function mapNode(n, graph) {
    if (n.type === "group") {
      const names = n.members.slice(0, 15).map((/** @type {any} */ f) => f.path);
      const more = n.members.length > names.length ? `\n…and ${n.members.length - names.length} more` : "";
      const where = n.folder || "the workspace root";
      const changedGroup = n.role === "changed";
      /** @type {Record<string, number>} */
      const counts = {};
      for (const f of n.members) {
        counts[f.status] = (counts[f.status] || 0) + 1;
      }
      const mix = ["created", "modified", "deleted"]
        .filter((st) => counts[st])
        .map((st) => `${counts[st]} ${CHANGE_LETTER[st]}`)
        .join(" · ");
      const node = el(
        "button",
        {
          class: `map-node group role-${n.role}`,
          type: "button",
          "aria-expanded": "false",
          title: `${n.members.length} files in ${where} ${changedGroup ? "changed in this turn" : "import a changed file"}:\n${names.join("\n")}${more}\nClick to show them one by one.`,
        },
        el("span", { class: "letter group-count" }, String(n.members.length)),
        el("span", { class: "map-name" }, n.folder ? `${n.folder}/` : "(workspace root)"),
        el("span", { class: "map-dir group-note" }, `${changedGroup ? mix : `${n.members.length} files`} · click to show`),
      );
      node.addEventListener("click", () => {
        expanded.add(n.id);
        renderMap();
      });
      return node;
    }
    const f = n.file;
    const changed = n.type === "changed";
    const { name, dir } = splitPath(f.path);
    const node = el(
      "button",
      {
        class: `map-node role-${n.type}${changed ? ` status-${f.status}` : " no-letter"}`,
        type: "button",
        title: mapNodeTitle(n, graph),
      },
      changed ? el("span", { class: `letter change-${f.status}` }, CHANGE_LETTER[f.status]) : null,
      el("span", { class: "map-name" }, name),
      el("span", { class: "map-dir" }, dir),
    );
    node.addEventListener("click", () => {
      if (changed) {
        openPath(f.path, changedFile(f.path) || f);
      } else {
        vscode.postMessage({ type: "openFile", path: f.path });
      }
    });
    return node;
  }

  /**
   * @param {any} n
   * @param {any} graph
   */
  function mapNodeTitle(n, graph) {
    /** @param {any} node */
    const label = (node) => (node.type === "group" ? `${node.members.length} files in ${node.folder || "the workspace root"}` : splitPath(node.file.path).name);
    const imports = [];
    const usedBy = [];
    for (const e of graph.edges) {
      if (e.from === n) {
        imports.push(label(e.to) + (e.kind === "added" ? " (new this turn)" : e.kind === "broken" ? " (deleted this turn)" : ""));
      } else if (e.to === n) {
        usedBy.push(label(e.from) + (e.kind === "added" ? " (new this turn)" : e.kind === "broken" ? " (still imports it)" : ""));
      }
    }
    const lines = [`${n.file.path} — ${n.type === "changed" ? CHANGE_LABEL[n.file.status] : "not changed in this turn"}`];
    if (imports.length) {
      lines.push(`Imports: ${imports.join(", ")}`);
    }
    if (usedBy.length) {
      lines.push(`Imported by: ${usedBy.join(", ")}`);
    }
    lines.push(n.type === "changed" ? "Click to see this turn's diff." : "Click to open.");
    return lines.join("\n");
  }

  /** @param {any} m */
  function mapSummary(m) {
    const changedPaths = new Set(m.nodes.filter((/** @type {any} */ f) => f.role === "changed").map((/** @type {any} */ f) => f.path));
    const between = m.edges.filter((/** @type {any} */ e) => changedPaths.has(e.from) && changedPaths.has(e.to)).length;
    const users = m.dependentsTotal;
    const row = el(
      "div",
      { class: "map-summary" },
      [
        plural(changedPaths.size, "changed file"),
        `${plural(between, "import")} between them`,
        `${plural(users, "other file")} use${users === 1 ? "s" : ""} them`,
      ].join(" · "),
    );
    if (expanded.size) {
      const regroup = el("button", { class: "text-button", type: "button" }, "Group folders again");
      regroup.addEventListener("click", () => {
        expanded = new Set();
        renderMap();
      });
      row.append(regroup);
    }
    return row;
  }

  /** @param {any} graph */
  function mapLegend(graph) {
    const kinds = new Set(graph.edges.map((/** @type {any} */ e) => e.kind));
    const item = (/** @type {string} */ swatch, /** @type {string} */ text) =>
      el("span", { class: "legend-item" }, el("span", { class: `swatch ${swatch}`, "aria-hidden": "true" }), text);
    return el(
      "div",
      { class: "legend", "aria-label": "Legend" },
      item("swatch-changed", "Changed in this turn"),
      item("swatch-dependent", "Imports a changed file, not changed"),
      item("swatch-import", "Arrow: imports"),
      item("swatch-down", "On hover: what it imports"),
      item("swatch-up", "On hover: what imports it"),
      item("swatch-indirect", "Dotted: through other files"),
      kinds.has("added") ? item("swatch-added", "Import added this turn") : null,
      kinds.has("broken") ? item("swatch-broken", "Imports a file this turn deleted") : null,
    );
  }

  /**
   * @param {any[]} files
   * @param {boolean} hasGraph
   */
  function unlinkedList(files, hasGraph) {
    const chips = el("div", { class: "meta" });
    const shown = showAllUnlinked ? files : files.slice(0, UNLINKED_SHOWN);
    for (const f of shown) {
      const chip = el(
        "button",
        { class: "link chip chip-write", type: "button", title: `${f.path} — ${CHANGE_LABEL[f.status]}` },
        el("span", { class: `letter change-${f.status}` }, CHANGE_LETTER[f.status]),
        splitPath(f.path).name,
      );
      chip.addEventListener("click", () => openPath(f.path, changedFile(f.path) || f));
      chips.append(chip);
    }
    if (shown.length < files.length) {
      const all = el("button", { class: "text-button", type: "button" }, `Show all ${files.length.toLocaleString()}`);
      all.addEventListener("click", () => {
        showAllUnlinked = true;
        renderMap();
      });
      chips.append(all);
    }
    return el(
      "section",
      { class: "map-unlinked" },
      el("h2", {}, hasGraph ? "Changed, no imports to or from the files above" : "Changed files", el("span", { class: "count" }, String(files.length))),
      chips,
    );
  }

  /** @param {any} m */
  function mapNotes(m) {
    const shown = m.nodes.filter((/** @type {any} */ f) => f.role === "dependent").length;
    /** @param {string} text */
    const warn = (text) => el("li", { class: "warn-note" }, icon("warning"), el("span", {}, text));
    const notes = [
      el("li", {}, m.live ? "Read from the files as they are now; the map updates while the turn runs." : "Read from the files as they were at the end of this turn."),
    ];
    if (m.notRead.length) {
      notes.push(warn(`Imports not read for ${plural(m.notRead.length, "changed file")} in other languages: ${names(m.notRead)}.`));
    }
    if (m.unreadable.length) {
      notes.push(warn(`${plural(m.unreadable.length, "changed file")} could not be read (too large, binary, or no stored copy), so ${m.unreadable.length === 1 ? "its" : "their"} imports are missing: ${names(m.unreadable)}.`));
    }
    if (m.skipped) {
      notes.push(warn(`${plural(m.skipped, "other file")} could not be read while looking for files that use the changed ones (too large, binary, or no stored copy).`));
    }
    if (m.scanLimited) {
      notes.push(warn(`Stopped after reading ${m.scanned.toLocaleString()} files, so some files that use the changed ones may be missing.`));
    }
    if (m.dependentsTotal > shown) {
      notes.push(warn(`Showing ${shown} of ${m.dependentsTotal.toLocaleString()} files that use a changed file.`));
    }
    if (m.aliasError) {
      notes.push(warn(`Path aliases not used: ${m.aliasError}.`));
    }
    notes.push(
      el(
        "li",
        {},
        `Imports are read from JavaScript, TypeScript, Vue, Svelte, Astro and Python files${m.aliasSource ? `, with path aliases from ${m.aliasSource}` : ""}. Not followed: packages, aliases outside the root tsconfig.json or jsconfig.json, AMD define() modules, and import paths built at runtime.`,
      ),
    );
    return el("ul", { class: "map-notes" }, ...notes);
  }

  /** @param {string[]} paths */
  function names(paths) {
    const shown = paths.slice(0, 5).map((p) => splitPath(p).name);
    return shown.join(", ") + (paths.length > shown.length ? `, and ${paths.length - shown.length} more` : "");
  }

  /**
   * @param {number} n
   * @param {string} word
   */
  function plural(n, word) {
    return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
  }

  // ---- Replay -----------------------------------------------------------------

  function togglePlay() {
    if (replay.playing) {
      replay.playing = false;
      clearTimeout(replay.timer);
      updateControls();
      return;
    }
    if (!replay.active || replay.cursor >= flat.length - 1) {
      replay.active = true;
      replay.cursor = 0;
      applyReplay(true);
    }
    replay.playing = true;
    scheduleNext();
    updateControls();
  }

  /** @param {number} delta */
  function step(delta) {
    replay.playing = false;
    clearTimeout(replay.timer);
    if (!replay.active) {
      replay.active = true;
      replay.cursor = delta > 0 ? 0 : flat.length - 1;
    } else {
      replay.cursor = Math.max(0, Math.min(flat.length - 1, replay.cursor + delta));
    }
    applyReplay(true);
  }

  function stopReplay() {
    replay.active = false;
    replay.playing = false;
    replay.cursor = 0;
    clearTimeout(replay.timer);
  }

  function scheduleNext() {
    clearTimeout(replay.timer);
    if (!replay.playing) {
      return;
    }
    if (replay.cursor >= flat.length - 1) {
      // A live turn keeps going: wait at the end for new steps.
      if (!model || !model.live) {
        replay.playing = false;
        updateControls();
        return;
      }
      replay.timer = setTimeout(scheduleNext, 1000);
      return;
    }
    replay.timer = setTimeout(() => {
      replay.cursor++;
      applyReplay(true);
      scheduleNext();
    }, delayBefore(replay.cursor + 1) / replay.speed);
  }

  /**
   * Pace by the real gap between steps, compressed: a long command still
   * feels longer than a quick read, but nothing waits more than 2s.
   * @param {number} seq
   */
  function delayBefore(seq) {
    const prev = timeOf(flat[seq - 1]);
    const cur = timeOf(flat[seq]);
    const base = 650;
    if (prev && cur && cur >= prev) {
      return Math.min(2000, base + 260 * Math.log2(1 + (cur - prev) / 1000));
    }
    return base;
  }

  /** @param {any} node */
  function timeOf(node) {
    if (!node || !model) {
      return undefined;
    }
    if (node.type === "prompt") {
      return model.startedAt;
    }
    if (node.type === "result") {
      return model.endedAt;
    }
    return node.type === "group" ? node.steps[0].timestamp : node.step.timestamp;
  }

  /** @param {boolean} animate */
  function applyReplay(animate) {
    const flowWrap = app.querySelector(".flow-wrap");
    if (flowWrap) {
      flowWrap.classList.toggle("replaying", replay.active);
    }
    /** @type {HTMLElement | undefined} */
    let activeEl;
    for (const node of app.querySelectorAll(".node[data-seq]")) {
      const seq = Number(/** @type {HTMLElement} */ (node).dataset.seq);
      node.classList.toggle("future", replay.active && seq > replay.cursor);
      const active = replay.active && seq === replay.cursor;
      node.classList.toggle("active", active);
      if (active) {
        activeEl = /** @type {HTMLElement} */ (node);
      }
    }
    // Files light up as the replay first touches them.
    const touched = new Set();
    if (replay.active) {
      for (let i = 0; i <= replay.cursor && i < flat.length; i++) {
        for (const f of filesOf(flat[i])) {
          touched.add(pathKey(f.path));
        }
      }
    }
    for (const [key, row] of fileRows) {
      row.classList.toggle("untouched", replay.active && !touched.has(key));
    }
    if (animate && replay.active) {
      for (const f of filesOf(flat[replay.cursor])) {
        pulse(fileRows.get(pathKey(f.path)), f.access);
      }
      if (activeEl) {
        activeEl.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
      }
    }
    updateControls();
  }

  /** @param {any} node */
  function filesOf(node) {
    if (!node || !model) {
      return [];
    }
    if (node.type === "step") {
      return node.step.files;
    }
    if (node.type === "group") {
      return node.steps.flatMap((/** @type {any} */ s) => s.files);
    }
    if (node.type === "result") {
      return model.changed.map((/** @type {any} */ f) => ({ path: f.path, access: "write" }));
    }
    return [];
  }

  /**
   * @param {HTMLElement | undefined} row
   * @param {string} access
   */
  function pulse(row, access) {
    if (!row || reduceMotion) {
      return;
    }
    const cls = access === "write" ? "pulse-write" : "pulse-read";
    row.classList.remove("pulse-read", "pulse-write");
    void row.offsetWidth; // Restart the animation.
    row.classList.add(cls);
  }

  function updateControls() {
    const play = app.querySelector("#play");
    const scrub = /** @type {HTMLInputElement | null} */ (app.querySelector("#scrub"));
    const progress = app.querySelector("#progress");
    const showAll = /** @type {HTMLButtonElement | null} */ (app.querySelector("#show-all"));
    if (!play || !scrub || !progress || !showAll) {
      return;
    }
    const total = flat.length - 1;
    const finished = replay.active && !replay.playing && replay.cursor >= total;
    play.replaceChildren(
      icon(replay.playing ? "pause" : "play"),
      replay.playing ? "Pause" : finished ? "Replay again" : replay.active ? "Resume" : "Replay",
    );
    scrub.value = String(replay.active ? replay.cursor : total);
    progress.textContent = replay.active ? `${replay.cursor} / ${total}` : `${total} / ${total}`;
    showAll.disabled = !replay.active;
  }

  /** @param {KeyboardEvent} event */
  function onKeyDown(event) {
    if (view !== "steps") {
      return; // Replay keys belong to the Steps view.
    }
    const target = event.target;
    if (target instanceof Element && target.closest("button, input, summary, details pre")) {
      return; // Let focused controls handle their own keys.
    }
    if (event.key === " ") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "ArrowRight") {
      step(1);
    } else if (event.key === "ArrowLeft") {
      step(-1);
    } else if (event.key === "Escape" && replay.active) {
      stopReplay();
      applyReplay(false);
    }
  }

  // ---- Hover links between cards and files -------------------------------------

  /**
   * @param {HTMLElement} shell
   * @param {any[]} files
   */
  function registerFiles(shell, files) {
    const keys = new Set(files.map((f) => pathKey(f.path)));
    for (const key of keys) {
      const list = nodesByFile.get(key) || [];
      list.push(shell);
      nodesByFile.set(key, list);
    }
    if (!keys.size) {
      return;
    }
    // Hovering (or focusing) a step lights up its files in the list and every
    // other step that touched one of them, and dims the rest of the flow.
    /** @param {boolean} on */
    const focusConnected = (on) => {
      for (const k of keys) {
        fileRows.get(k)?.classList.toggle("linked", on);
        for (const node of nodesByFile.get(k) || []) {
          node.classList.toggle("linked", on);
        }
      }
      app.querySelector(".flow-wrap")?.classList.toggle("focusing", on);
    };
    shell.addEventListener("mouseenter", () => focusConnected(true));
    shell.addEventListener("mouseleave", () => focusConnected(false));
    shell.addEventListener("focusin", () => focusConnected(true));
    shell.addEventListener("focusout", () => focusConnected(false));
  }

  /**
   * @param {string} key
   * @param {boolean} on
   */
  function highlightFile(key, on) {
    const flowWrap = app.querySelector(".flow-wrap");
    flowWrap?.classList.toggle("focusing", on);
    for (const node of nodesByFile.get(key) || []) {
      node.classList.toggle("linked", on);
    }
  }

  // ---- Helpers ------------------------------------------------------------------

  /** The file a step's title should link to: what it changed, else what it read. */
  /** @param {any} s */
  function primaryFile(s) {
    if (!s.files.length || s.kind === "command") {
      return undefined;
    }
    return s.files.find((/** @type {any} */ f) => f.access === "write") || s.files[0];
  }

  /** @param {string} path */
  function changedFile(path) {
    const key = pathKey(path);
    return model.changed.find((/** @type {any} */ f) => pathKey(f.path) === key);
  }

  /**
   * What became of a file a step wrote, relative to the turn's net changes.
   * @param {any} f
   * @param {any} changed
   */
  function writeOutcome(f, changed) {
    if (changed) {
      return "changed";
    }
    if (!f.inWorkspace) {
      return "outside";
    }
    if (model.ignored.includes(f.path)) {
      return "ignored";
    }
    return model.live ? "" : "unchanged";
  }

  /** @param {string} outcome */
  function outcomeText(outcome) {
    switch (outcome) {
      case "outside":
        return " — outside the workspace, not tracked";
      case "ignored":
        return " — ignored by Agent Change Guard, not tracked";
      case "unchanged":
        return " — no net change by the end of the turn";
      default:
        return "";
    }
  }

  /** @param {any} f */
  function fileTitle(f) {
    const parts = [f.path];
    if (f.status) {
      parts.push(CHANGE_LABEL[f.status]);
    }
    if (f.explained === false) {
      parts.push("No agent step wrote this file");
    }
    if (f.status && !f.canDiff) {
      parts.push("Too large to diff");
    }
    return parts.join(" — ");
  }

  /**
   * @param {number | undefined} added
   * @param {number | undefined} removed
   */
  function delta(added, removed) {
    return el(
      "span",
      { class: "delta" },
      el("span", { class: "added" }, `+${added || 0}`),
      el("span", { class: "removed" }, `−${removed || 0}`),
    );
  }

  /**
   * @param {any[]} steps
   * @param {(s: any) => boolean} predicate
   */
  function countSteps(steps, predicate) {
    let n = 0;
    for (const s of steps) {
      if (predicate(s)) {
        n++;
      }
      if (s.children) {
        n += countSteps(s.children, predicate);
      }
    }
    return n;
  }

  /**
   * Distinct files the steps (and subagent steps) accessed this way.
   * @param {any[]} steps
   * @param {"read" | "write"} access
   */
  function countFiles(steps, access) {
    const keys = new Set();
    /** @param {any[]} list */
    const visit = (list) => {
      for (const s of list) {
        for (const f of s.files) {
          if (f.access === access) {
            keys.add(pathKey(f.path));
          }
        }
        if (s.children) {
          visit(s.children);
        }
      }
    };
    visit(steps);
    return keys.size;
  }

  /** @param {number | undefined} timestamp */
  function relativeTime(timestamp) {
    if (!timestamp || !model.startedAt || timestamp < model.startedAt) {
      return "";
    }
    const seconds = Math.round((timestamp - model.startedAt) / 1000);
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `+${m}:${String(s).padStart(2, "0")}`;
  }

  /** @param {number} ms */
  function formatDuration(ms) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) {
      return `${seconds}s`;
    }
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
      return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
    }
    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  }

  /** @param {string} agent */
  function agentName(agent) {
    return { claude: "Claude Code", codex: "Codex", cursor: "Cursor", manual: "Manual" }[agent] || agent;
  }

  /** Same rule as pathKey in src/turnTrace.ts: case-insensitive on macOS/Windows. */
  /** @param {string} p */
  function pathKey(p) {
    return /Mac|Win/.test(navigator.platform) ? p.toLowerCase() : p;
  }

  /** @param {string} p */
  function splitPath(p) {
    const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    return i === -1 ? { name: p, dir: "" } : { name: p.slice(i + 1), dir: p.slice(0, i) };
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
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, ...args] of ICONS[name] || ICONS.other) {
      const shape = document.createElementNS(ns, String(tag));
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
