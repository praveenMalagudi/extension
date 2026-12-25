// The Agent Changes sidebar. The extension posts { type: "render", model } (see
// SidebarModel in src/sidebarModel.ts), { type: "details" } for a message that
// was asked for, { type: "question" } and { type: "notice" }. This page says
// what was clicked; the extension does it.
// This script only ever builds DOM nodes with text, never HTML strings,
// because the model carries messages, commands and file names.
// @ts-check
(function () {
  "use strict";

  // @ts-ignore — provided by the webview host.
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));
  const SVG_NS = "http://www.w3.org/2000/svg";
  const CURRENT = "current";
  const TIP_DELAY_MS = 500;
  /** A message's title shows two lines; the rest is in its tip. */
  const MAX_TITLE_CHARS = 400;
  const NOTICE_MS = 8000;
  /** Sessions worked with in these last days are listed as recent. */
  const RECENT_DAYS = 7;

  /** 16×16 stroke icons. */
  const ICONS = {
    dots: "M3.5 8h.01M8 8h.01M12.5 8h.01",
    down: "M4 6l4 4 4-4",
    right: "M6 4l4 4-4 4",
    plus: "M8 3v10M3 8h10",
    search: "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.3 10.3l3.2 3.2",
    diff: "M8 3v6M5 6h6M5 12.5h6",
    undo: "M5.5 3L3 5.5 5.5 8M3 5.5h6.5a3.5 3.5 0 0 1 0 7H6",
    trash: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5",
    link: "M9.5 3H13v3.5M13 3L7.5 8.5M11 9.5V13H3V5h3.5",
    close: "M4 4l8 8M12 4l-8 8",
    keep: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5 8h6",
    clock: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 5v3.2l2 1.3",
    check: "M3.5 8.5l3 3 6-7",
    stopped: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6 6h4v4H6z",
    read: "M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8zM8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z",
    web: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c2.4 2 2.4 10 0 12M8 2c-2.4 2-2.4 10 0 12",
    edit: "M10.5 3L13 5.5 6 12.5l-3 .5.5-3z",
    write: "M4 2.5h5l3 3v8H4zM9 2.5v3h3M8 7.5v4M6 9.5h4",
    delete: "M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5",
    command: "M2.5 3.5h11v9h-11zM5 6.5L6.8 8 5 9.5M8.5 10H11",
    agent: "M4 6h8v6.5H4zM8 6V3.5M6.5 9h.01M9.5 9h.01M2.5 8.5v2M13.5 8.5v2",
    other: "M10 3a3 3 0 0 0-2.8 4.1L3 11.3 4.7 13l4.2-4.2A3 3 0 0 0 13 6l-2 1-1.5-1.5z",
    info: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7.4v3.4M8 5.1h.01",
    shield: "M8 1.5L2.7 3.8v3.5c0 3.1 2.3 5.9 5.3 6.8 3-.9 5.3-3.7 5.3-6.8V3.8zM5.4 8l1.8 1.8 3.4-3.6",
  };
  const STATUS = { active: "Recording", ended: "Ended", accepted: "Accepted", reverted: "Reverted" };
  const CHANGE = { created: ["A", "Created"], modified: ["M", "Modified"], deleted: ["D", "Deleted"] };
  /** Step kind → name, and what it is called when counted. */
  const STEP = {
    read: ["Read", "read", "reads"],
    search: ["Search", "search", "searches"],
    web: ["Web", "web request", "web requests"],
    edit: ["Edit", "edit", "edits"],
    write: ["Write", "file written", "files written"],
    delete: ["Delete", "delete", "deletes"],
    command: ["Run", "command", "commands"],
    agent: ["Subagent", "subagent", "subagents"],
    other: ["Tool", "other tool", "other tools"],
  };
  const STEP_STATUS = {
    error: ["failed", "is-error"],
    interrupted: ["interrupted", "is-error"],
    rejected: ["rejected", "is-warn"],
    running: ["running", "is-running"],
  };
  const STARTED_BY = {
    manual: "You",
    claude: "A message to Claude Code",
    codex: "A message to Codex",
    cursor: "Cursor",
  };
  const GONE = "This session’s saved copies were deleted, so it can no longer be compared, restored or reverted.";
  const NO_AGENT_EDIT =
    "Changed in this message, but no recorded agent step wrote it. It may have been changed by a shell command, a formatter or build step, another tool, or by you.";

  // ---- State -------------------------------------------------------------------

  /** @type {any} */
  let model = null;
  let failure = "";
  /** What the user opened. Survives the page being thrown away while hidden. */
  const ui = Object.assign(
    { session: "", view: "", open: {}, steps: {}, filter: false, q: "", usage: false, since: true, switcher: false, find: "", scroll: 0 },
    vscode.getState() || {},
  );
  /** Subagent steps that are unfolded. */
  const subs = new Set();
  /** Checkpoint id → its details, once asked for and received. */
  /** @type {Map<string, any>} */
  const loaded = new Map();
  /** @type {Set<string>} */
  const asked = new Set();
  /** Turn key → a number that changes with its details. */
  /** @type {Map<string, number>} */
  const revisions = new Map();
  let currentDetails = "";
  let revision = 0;
  /** What was opened last: a file row ("turn:path"), or a message ("turn:"). */
  let selected = "";
  /** @type {{ text: string, level: string, undo: boolean } | null} */
  let notice = null;
  /** @type {any} */
  let noticeTimer;
  /** The answer to the last search of all sessions. */
  /** @type {{ q: string, hits: any[] }} */
  let found = { q: "", hits: [] };
  /** The message to go to once its session is shown. */
  /** @type {{ session: string, turn: string } | null} */
  let jump = null;
  /** @type {any} */
  let sheet = null;
  /** @type {any} */
  let beforeSheet = null;

  // ---- The page's fixed parts ----------------------------------------------------

  const head = h("header.head");
  const findInput = /** @type {HTMLInputElement} */ (
    h("input", {
      type: "text",
      "aria-label": "Search all sessions",
      placeholder: "Search checkpoints, files or sessions",
      "data-k": "find",
      oninput: () => find(findInput.value),
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Escape") {
          findInput.value ? find("") : toggleSwitcher();
        } else if (e.key === "Enter" && !e.isComposing && searching()) {
          const first = /** @type {HTMLElement | null} */ (sessionList.querySelector("[data-first]"));
          if (first) {
            first.click();
          }
        }
      },
    })
  );
  const sessionList = h("div.sessions", { "aria-label": "Sessions", onscroll: () => hideTip() });
  const sessionBox = h("div.switcher", {}, h("div.find", {}, icon("search"), findInput), sessionList);
  const tabs = h("div.tabs");
  const filterInput = /** @type {HTMLInputElement} */ (
    h("input", {
      type: "text",
      "aria-label": "Filter by file or message",
      placeholder: "File name or message",
      "data-k": "filter-input",
      oninput: () => {
        ui.q = filterInput.value;
        save();
        draw();
      },
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Escape") {
          toggleFilter();
        }
      },
    })
  );
  const filterBox = h("div.filter", {}, filterInput);
  const messageList = h("div.messages");
  const sinceBox = h("div.since");
  const fileList = h("div.files");
  const listNote = h("p.muted");
  const list = h("div.list", { onscroll: onScroll }, listNote, sinceBox, messageList, fileList);
  const noticeBox = h("div", { role: "status" });
  const usageBox = h("footer.usage");
  const page = h("div.page", {}, head, sessionBox, tabs, filterBox, list, noticeBox, usageBox);
  const emptyBox = h("div.empty");
  const layer = h("div");
  const tipBox = h("div.tip", { id: "tip", role: "tooltip", onmouseenter: () => { stopTipNext(); stopTipLeaving(); }, onmouseleave: () => hideTipSoon() });
  tipBox.hidden = true;
  page.append(emptyBox);
  app.append(page, layer, tipBox);
  filterInput.value = ui.q;
  findInput.value = ui.find;

  /** Asks for a message's details when it comes into view. */
  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const turn = entry.isIntersecting && entry.target.getAttribute("data-turn");
              if (turn) {
                askForDetails(turn);
              }
            }
          },
          { root: list, rootMargin: "300px 0px" },
        );

  // ---- Messages from the extension --------------------------------------------------

  window.addEventListener("message", (event) => {
    const msg = event.data;
    switch (msg && msg.type) {
      case "render":
        failure = "";
        onModel(msg.model, msg.everything === true);
        break;
      case "failed":
        failure = msg.text;
        draw();
        break;
      case "details":
        loaded.set(msg.turn, msg.details);
        revisions.set(msg.turn, ++revision);
        draw();
        break;
      case "found":
        found = msg;
        draw();
        break;
      case "notice":
        showNotice(msg);
        break;
      case "question":
        openSheet(msg);
        break;
    }
  });

  /**
   * @param {any} next
   * @param {boolean} everything
   */
  function onModel(next, everything) {
    model = next;
    if (everything) {
      loaded.clear();
      asked.clear();
      revisions.clear();
    }
    const id = model.session ? model.session.id : "";
    if (id !== ui.session) {
      Object.assign(ui, { session: id, view: "", q: "", filter: false, scroll: 0 });
      filterInput.value = "";
      list.scrollTop = 0;
    }
    if (!model.session) {
      ui.switcher = false;
    }
    const known = new Set(model.sessions.map((/** @type {any} */ s) => s.id));
    for (const map of [ui.open, ui.steps]) {
      for (const key of Object.keys(map)) {
        if (!known.has(key.slice(0, key.lastIndexOf(":")))) {
          delete map[key];
        }
      }
    }
    const turn = model.session && model.session.turns.find((/** @type {any} */ t) => t.details);
    const details = turn ? JSON.stringify(turn.details) : "";
    if (details !== currentDetails) {
      currentDetails = details;
      revisions.set(CURRENT, ++revision);
    }
    save();
    draw();
    if (ui.switcher && ui.find.trim()) {
      send("search", { q: ui.find }); // What there is to find may have changed.
    }
  }

  /** @param {string} turn */
  function askForDetails(turn) {
    if (!asked.has(turn) && turn !== CURRENT) {
      asked.add(turn);
      send("details", { turn });
    }
  }

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [extra]
   */
  function send(type, extra) {
    vscode.postMessage({ type, session: model && model.session ? model.session.id : undefined, ...extra });
  }

  function save() {
    vscode.setState(ui);
  }

  // ---- Drawing ------------------------------------------------------------------------

  /** A press is under way: replacing the button now would lose the click. */
  let pressed = false;
  let drawLater = false;
  /** Buttons lose the keyboard and get it back while they are drawn again. */
  let drawing = false;
  let restoreScroll = true;
  /** What each part was last drawn from. */
  /** @type {Map<HTMLElement, string>} */
  const drawn = new Map();
  /** @type {Map<string, { sign: string, node: HTMLElement }>} */
  let sections = new Map();

  document.addEventListener("pointerdown", () => (pressed = true), true);
  for (const type of ["pointerup", "pointercancel"]) {
    document.addEventListener(type, released, true);
  }
  window.addEventListener("blur", released);
  // Released outside the view, where this page is not told about it.
  document.addEventListener("pointermove", (e) => {
    if (pressed && e.buttons === 0) {
      released();
    }
  });
  // Before the button's own handler, which may need what it draws to be there.
  document.addEventListener("click", () => (pressed = false), true);

  function released() {
    // The click, if there is one, comes right after this event.
    setTimeout(() => {
      pressed = false;
      if (drawLater) {
        draw();
      }
    }, 0);
  }

  function draw() {
    if (pressed) {
      drawLater = true;
      return;
    }
    drawLater = false;
    drawing = true;
    try {
      drawAll();
    } finally {
      drawing = false;
    }
  }

  function drawAll() {
    const focused = document.activeElement && document.activeElement.getAttribute("data-k");
    const session = model && model.session;
    const listing = !!session && !ui.switcher;

    fill(emptyBox, !session || failure ? [failure, !!model, model && model.autoStart] : null, emptyNodes);
    if (failure) {
      // Better nothing than something out of date.
      for (const part of [head, sessionBox, tabs, filterBox, list, noticeBox, usageBox]) {
        part.hidden = true;
      }
      return;
    }
    const goal = listing && jump && jump.session === session.id && session.turns.find((/** @type {any} */ t) => jump && t.key === jump.turn);
    if (goal) {
      Object.assign(ui, { view: "messages", filter: false, q: "" });
      filterInput.value = "";
      ui.open[`${session.id}:${goal.n}`] = true;
      selected = `${goal.key}:`;
      save();
    }
    fill(head, session ? [headFacts(session), ui.switcher] : null, () => headNodes(session));
    sessionBox.hidden = !session || !ui.switcher;
    fill(sessionList, session && ui.switcher ? [model.sessions, session.id, searching() && found] : null, switcherNodes);
    fill(tabs, listing ? [viewOf(session), session.turns.length, session.files.length, ui.filter] : null, () => tabNodes(session));
    filterBox.hidden = !listing || !ui.filter;
    list.hidden = !listing;
    if (listing) {
      drawList(session);
    }
    fill(usageBox, listing && session.usage ? [session.usage, ui.usage] : null, () => usageNodes(session.usage));
    drawNotice();

    if (listing && restoreScroll) {
      restoreScroll = false;
      list.scrollTop = ui.scroll;
    }
    if (goal) {
      jump = null;
      /** @type {any} */ (sections.get(`${session.id}:${goal.key}`)).node.scrollIntoView({ block: "start" });
      /** @type {HTMLElement} */ (page.querySelector(`[data-k="${CSS.escape(`m:${goal.key}`)}"]`)).focus({ preventScroll: true });
      return;
    }
    if (tipFor && !tipFor.isConnected) {
      keepTip();
    }
    if (focused && !sheet && document.activeElement !== null && document.activeElement.getAttribute("data-k") !== focused) {
      const again = /** @type {HTMLElement | null} */ (page.querySelector(`[data-k="${CSS.escape(focused)}"]`));
      if (again) {
        again.focus({ preventScroll: true });
      }
    }
  }

  /**
   * Draw a part again if what it is drawn from changed. Null hides it.
   * @param {HTMLElement} part
   * @param {unknown} from
   * @param {() => (Node | null)[]} build
   */
  function fill(part, from, build) {
    part.hidden = from === null;
    if (from === null) {
      return;
    }
    const sign = JSON.stringify(from);
    if (drawn.get(part) !== sign) {
      drawn.set(part, sign);
      part.replaceChildren(.../** @type {Node[]} */ (build().filter(Boolean)));
    }
  }

  /**
   * Make `nodes` the children of `parent`, leaving those that stay in place.
   * @param {HTMLElement} parent
   * @param {HTMLElement[]} nodes
   */
  function place(parent, nodes) {
    nodes.forEach((node, i) => {
      if (parent.children[i] !== node) {
        parent.insertBefore(node, parent.children[i] || null);
      }
    });
    while (parent.children.length > nodes.length) {
      /** @type {Element} */ (parent.children[nodes.length]).remove();
    }
  }

  /** @param {any} session */
  function viewOf(session) {
    return ui.view || (session.turns.length > 0 ? "messages" : "files");
  }

  // ---- Session --------------------------------------------------------------------------

  function emptyNodes() {
    if (failure) {
      return [h("div", { role: "alert" }, h("h2", {}, "The sessions could not be shown"), h("p.is-error", {}, failure))];
    }
    if (!model) {
      return [h("p.muted", {}, "Loading sessions…")];
    }
    return [
      icon("shield"),
      h("div", {},
        h("h2", {}, "No agent sessions yet"),
        h("p.muted", {}, model.autoStart
          ? "Send a message to Claude Code or Codex and a session starts by itself. For any other agent, start one here first."
          : "Start a session before the agent begins, and its changes are listed here.")),
      h("button.btn.primary", { onclick: () => send("startSession"), "data-k": "empty-start" }, "Start session"),
    ];
  }

  /**
   * What the header shows, without what it does not: files and steps change often.
   * @param {any} s
   */
  function headFacts(s) {
    return [s.id, s.title, s.status, s.startedAt, s.endedAt, s.agent, s.rewindable, s.undo, s.hasCurrent, s.files.length, s.added, s.removed,
      s.turns.map((/** @type {any} */ t) => [t.key, t.label, t.files.length]), s.since.length];
  }

  /** @param {any} session */
  function headNodes(session) {
    const active = session.status === "active";
    const files = session.files.length;
    const counted = session.rewindable && session.added !== undefined;
    return [
      h("div.head-top", {},
        h("button.session-btn", { onclick: toggleSwitcher, "aria-expanded": String(ui.switcher), title: `${session.title}\n\nSwitch session`, "data-k": "switch" },
          h("span.session-title", {}, h("span.cut", {}, session.title), icon("down")),
          h("span.meta", {}, h(active ? "span.dot.active" : "span.dot"),
            h("span.cut", {}, active ? `Recording since ${when(session.startedAt)}` : `${STATUS[/** @type {keyof typeof STATUS} */ (session.status)]}, started ${when(session.startedAt)}`))),
        menuButton("Session actions", "session-menu", () => sessionMenu(model.session), () => sessionDetails(model.session))),
      ui.switcher ? null : h("div.summary.nums", {},
        h("span.count", {}, many(files, "file")),
        counted ? h("span.lines.plus", {}, `+${session.added}`) : null,
        counted ? h("span.lines.minus", {}, `−${session.removed}`) : null,
        session.turns.length ? h("span.messages", {}, many(session.turns.length, "message")) : null),
      !ui.switcher && session.rewindable && files > 0 ? h("div.decide", {},
        h("button.btn.primary", { onclick: () => send("acceptSession"), "data-k": "accept" }, "Accept all…"),
        h("button.btn", { onclick: () => send("revertSession"), "data-k": "revert" }, "Revert all…")) : null,
      !ui.switcher && !session.rewindable ? h("p.gone", {}, GONE) : null,
    ];
  }

  /** @param {any} session */
  function sessionDetails(session) {
    const gone = !session.rewindable && session.status !== "accepted";
    return [
      ["Status", STATUS[/** @type {keyof typeof STATUS} */ (session.status)] + (gone ? ", copies deleted" : "")],
      ["Started", fullTime(session.startedAt)],
      ...(session.endedAt && session.status !== "active" ? [["Ended", fullTime(session.endedAt)]] : []),
      ["Started by", STARTED_BY[/** @type {keyof typeof STARTED_BY} */ (session.agent)] || session.agent],
    ];
  }

  /** @param {any} session */
  function sessionMenu(session) {
    const active = session.status === "active";
    return [
      { label: "Show turn flow…", run: () => pickTurn("turnFlow", "Show turn flow") },
      { label: "View change flow…", run: () => pickTurn("changeFlow", "View change flow") },
      active && { label: "Create checkpoint…", run: () => send("createCheckpoint") },
      active && { label: "End session", run: () => send("endSession") },
      session.rewindable && { label: "Accept session…", run: () => send("acceptSession") },
      session.rewindable && { label: "Revert session…", run: () => send("revertSession") },
      session.undo && { label: `Undo last ${session.undo}…`, run: () => send("undoLatest") },
      !active && { label: "Remove session…", run: () => send("removeSession") },
    ].filter(Boolean);
  }

  /**
   * Choose the message whose flow to open: newest first.
   * @param {string} type
   * @param {string} title
   */
  function pickTurn(type, title) {
    const session = model.session;
    const picks = session.turns
      .slice()
      .reverse()
      .map((/** @type {any} */ t) => ({ turn: t.key, label: `${t.n}. ${t.label}`, side: t.live ? "in progress" : many(t.files.length, "file") }));
    if (session.hasCurrent && !session.turns.some((/** @type {any} */ t) => t.key === CURRENT)) {
      picks.unshift({
        turn: CURRENT,
        label: picks.length ? "Changed since the last message" : "Changes so far",
        side: many(picks.length ? session.since.length : session.files.length, "file"),
      });
    }
    if (picks.length === 1) {
      send(type, { turn: picks[0].turn });
      return;
    }
    openSheet({ title, text: picks.length ? "Choose a message." : "This session has no messages yet.", picks, pick: type });
  }

  // ---- All sessions ---------------------------------------------------------------------------

  function toggleSwitcher() {
    ui.switcher = !ui.switcher;
    ui.find = findInput.value = "";
    save();
    draw();
    const next = ui.switcher ? findInput : page.querySelector('[data-k="switch"]');
    /** @type {HTMLElement} */ (next).focus();
  }

  /** @param {string} text */
  function find(text) {
    ui.find = findInput.value = text;
    save();
    if (text.trim()) {
      send("search", { q: text }); // The last results stay until the answer is here.
    } else {
      found = { q: "", hits: [] };
      draw();
    }
  }

  /** There is something to search for, and an answer to show. */
  function searching() {
    return ui.find.trim() !== "" && found.q !== "";
  }

  function switcherNodes() {
    const sorted = model.sessions.slice().sort((/** @type {any} */ a, /** @type {any} */ b) => b.at - a.at);
    if (searching()) {
      return foundNodes(sorted);
    }
    const since = Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    /** @param {string} title @param {string} info @param {(s: any) => boolean} belongs */
    const section = (title, info, belongs) => {
      const rows = sorted.filter(belongs);
      return rows.length ? [sectionHead(title, many(rows.length, "session"), info), ...rows.map((/** @type {any} */ s) => sessionRow(s, ""))] : [];
    };
    return [
      ...section("Recording now", "The session in progress. What the agent changes is saved in it, and each message you send is added to it, until it ends.", (s) => s.status === "active"),
      ...section("Recent", `Finished sessions that you worked with in the last ${RECENT_DAYS} days.`, (s) => s.status !== "active" && s.at >= since),
      ...section("Older", `Finished sessions that you last worked with more than ${RECENT_DAYS} days ago. You can still open and search them.`, (s) => s.status !== "active" && s.at < since),
      h("button.start-row", { onclick: () => send("startSession"), "data-k": "start" }, icon("plus"), "Start session"),
    ];
  }

  /**
   * @param {string} title
   * @param {string} side
   * @param {string} [info] What belongs in this section.
   */
  function sectionHead(title, side, info) {
    return h("div.section", {},
      h("h3", {}, title),
      info ? tipButton(h("button.icon-btn", { "aria-label": `What is in “${title}”?`, "data-k": `info:${title}` }, icon("info")), () => ({ head: title, facts: [[info]] })) : null,
      h("span.nums", {}, side));
  }

  /** @param {any[]} sorted */
  function foundNodes(sorted) {
    const hits = new Map(found.hits.map((hit) => [hit.id, hit]));
    const sessions = sorted.filter((s) => hits.has(s.id));
    const messages = found.hits.reduce((sum, hit) => sum + hit.messages.length + hit.more, 0);
    if (!sessions.length) {
      return [h("p.muted", {}, "No session, message or file matches. Only the first 80 characters of a message are searched.")];
    }
    const nodes = sessions.flatMap((s) => {
      const hit = hits.get(s.id);
      return [
        sessionRow(s, found.q),
        ...hit.messages.map((/** @type {any} */ m) =>
          h("button.hit", { onclick: () => select(s.id, m.turn), title: `Go to message ${m.n}: ${m.label}`, "data-k": `hit:${s.id}:${m.turn}` },
            h("span.hit-n.nums", {}, String(m.n)),
            h("span.grow", {},
              h("span.hit-label", {}, ...marked(m.label, found.q)),
              m.file ? h("span.hit-file", {}, ...marked(m.file, found.q)) : null))),
        hit.more ? h("p.hit-more", {}, `${hit.more} more in this session. Type more to narrow it down.`) : null,
      ];
    });
    // Enter goes to the first message, or to the session if only its name matches.
    const rows = nodes.filter((n) => n !== null);
    const first = rows.find((n) => n.matches(".hit")) || rows[0].children[0];
    first.setAttribute("data-first", "");
    return [
      sectionHead("Results", messages ? `${many(messages, "message")} in ${many(sessions.length, "session")}` : many(sessions.length, "session")),
      ...rows,
    ];
  }

  /**
   * @param {any} s
   * @param {string} q What to mark in its name.
   */
  function sessionRow(s, q) {
    const active = s.status === "active";
    const meta = [
      STATUS[/** @type {keyof typeof STATUS} */ (s.status)],
      !active && day(s.at),
      many(s.files, "file"),
      s.copiesDeleted && "copies deleted",
      s.messages && many(s.messages, "message"),
      s.tokens && `${s.tokens} tokens`,
    ].filter(Boolean).join(" · ");
    const shown = s.id === model.session.id;
    return h(shown ? "div.row.session-row.on" : "div.row.session-row", {},
      h("button", { onclick: () => select(s.id), title: s.title, "aria-current": shown ? "true" : undefined, "data-k": `session:${s.id}` },
        h("span.name.cut", {}, ...marked(s.title, q)),
        h("span.meta", {}, h(active ? "span.dot.active" : "span.dot"), h("span", {}, meta))),
      active ? null : h("span.actions", {},
        iconButton("trash", "Remove session", () => send("removeSession", { session: s.id }), `remove:${s.id}`)));
  }

  /**
   * `text` with every place where `q` is in it marked.
   * @param {string} text
   * @param {string} q
   * @returns {(string | HTMLElement)[]}
   */
  function marked(text, q) {
    const wanted = oneLine(q).toLowerCase();
    const lower = text.toLowerCase();
    // Lower case can be longer, and then the places in it are not those in the text.
    if (!wanted || lower.length !== text.length) {
      return [text];
    }
    const parts = [];
    let from = 0;
    for (let i = lower.indexOf(wanted); i >= 0; i = lower.indexOf(wanted, from)) {
      parts.push(text.slice(from, i), h("mark", {}, text.slice(i, i + wanted.length)));
      from = i + wanted.length;
    }
    return [...parts, text.slice(from)].filter((part) => part !== "");
  }

  /**
   * @param {string} id
   * @param {string} [turn] The message to go to.
   */
  function select(id, turn) {
    ui.switcher = false;
    jump = turn ? { session: id, turn } : null;
    save();
    showNotice(null);
    if (id === model.session.id) {
      draw();
    } else {
      send("select", { session: id });
    }
  }

  // ---- Tabs and filter ----------------------------------------------------------------------

  /** @param {any} session */
  function tabNodes(session) {
    const view = viewOf(session);
    /** @param {string} name @param {string} label @param {number} count */
    const tab = (name, label, count) =>
      h("button.tab", {
        "aria-pressed": String(view === name),
        "data-k": `tab:${name}`,
        onclick: () => {
          ui.view = name;
          list.scrollTop = 0;
          save();
          draw();
        },
      }, `${label} `, h("span", {}, String(count)));
    return [
      tab("messages", "Messages", session.turns.length),
      tab("files", "All files", session.files.length),
      h("span.grow"),
      iconButton("search", "Filter by file or message", toggleFilter, "filter", { "aria-pressed": String(ui.filter) }),
    ];
  }

  function toggleFilter() {
    ui.filter = !ui.filter;
    ui.q = "";
    filterInput.value = "";
    save();
    draw();
    const next = ui.filter ? filterInput : page.querySelector('[data-k="filter"]');
    /** @type {HTMLElement} */ (next).focus();
  }

  function onScroll() {
    ui.scroll = list.scrollTop;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(save, 200);
    hideTip();
  }
  /** @type {any} */
  let scrollTimer;

  // ---- The list --------------------------------------------------------------------------------

  /** @param {any} session */
  function drawList(session) {
    const q = ui.q.trim().toLowerCase();
    /** @param {string} text */
    const hit = (text) => !q || text.toLowerCase().includes(q);
    const messages = viewOf(session) === "messages";
    let shown = 0;

    const since = messages ? session.since.filter((/** @type {any} */ f) => hit(f.path)) : [];
    shown += since.length;
    fill(sinceBox, since.length ? [session.id, since, session.rewindable, ui.since, selected] : null, () => sinceNodes(session, since));

    messageList.hidden = !messages;
    if (messages) {
      const next = new Map();
      const newest = session.turns.length;
      for (const turn of session.turns.slice().reverse()) {
        const details = turn.details || loaded.get(turn.key);
        const texts = [turn.label, details ? details.sent || details.prompt : "", ...turn.files.map((/** @type {any} */ f) => f.path)];
        if (!texts.some(hit)) {
          continue;
        }
        const id = `${session.id}:${turn.n}`;
        const open = ui.open[id] === undefined ? turn.n === newest : ui.open[id];
        const stepsOpen = !!ui.steps[id];
        const { details: _, ...facts } = turn;
        const sign = JSON.stringify([facts, session.rewindable, session.startedAt, revisions.get(turn.key), open, stepsOpen,
          stepsOpen ? [...subs] : 0, selected.startsWith(`${turn.key}:`) ? selected : ""]);
        const key = `${session.id}:${turn.key}`;
        const before = sections.get(key);
        const section = before && before.sign === sign ? before : { sign, node: messageNode(session, turn, details, id, open, stepsOpen) };
        next.set(key, section);
        if (!details) {
          observer ? observer.observe(section.node) : askForDetails(turn.key);
        }
      }
      sections = next;
      place(messageList, [...next.values()].map((s) => s.node));
      shown += next.size;
    }

    const files = messages ? [] : session.files.filter((/** @type {any} */ f) => hit(f.path));
    shown += files.length;
    fill(fileList, files.length ? [session.id, files, session.rewindable, selected] : null,
      () => files.map((/** @type {any} */ f) => fileNode(session, f, undefined)));

    listNote.hidden = shown > 0;
    listNote.textContent = q
      ? "No file or message matches this filter."
      : messages
        ? "This session has no messages. Its changes are under All files."
        : session.status === "reverted"
          ? "Every file is back to how it was."
          : "No changes yet. Files show up here as the agent changes them.";
  }

  /**
   * @param {any} session
   * @param {any[]} since
   */
  function sinceNodes(session, since) {
    return [
      h("button.since-head", {
        "aria-expanded": String(ui.since),
        title: "What a revert, a restore or you changed after the last message",
        "data-k": "since",
        onclick: () => {
          ui.since = !ui.since;
          save();
          draw();
        },
      }, icon(ui.since ? "down" : "right", "small"), h("span.grow", {}, "Changed since the last message"), h("span.meta", {}, many(since.length, "file"))),
      ui.since ? h("div.since-body", {}, ...since.map((f) => fileNode(session, f, CURRENT))) : null,
      ui.since ? h("div.buttons", {}, ...flowButtons(CURRENT, "since")) : null,
    ];
  }

  /**
   * @param {string} turn
   * @param {string} k
   */
  function flowButtons(turn, k) {
    return [
      h("button.btn.tight", { onclick: () => send("turnFlow", { turn }), title: "Show turn flow", "data-k": `${k}:turnFlow` }, "Turn flow"),
      h("button.btn.tight", { onclick: () => send("changeFlow", { turn }), title: "View change flow", "data-k": `${k}:changeFlow` }, "Change flow"),
    ];
  }

  // ---- A message ----------------------------------------------------------------------------------

  /**
   * @param {any} session
   * @param {any} turn
   * @param {any} details Undefined until they are here.
   * @param {string} id
   * @param {boolean} open
   * @param {boolean} stepsOpen
   */
  function messageNode(session, turn, details, id, open, stepsOpen) {
    const k = `m:${turn.key}`;
    const state = details && details.state;
    const steps = details ? details.steps : [];
    const sentAt = details || !turn.agent ? (details && details.startedAt) || turn.at : undefined;
    const toggle = () => {
      ui.open[id] = !open;
      save();
      draw();
    };
    const canDiff = session.rewindable && turn.files.length > 0;
    const openAll = () => {
      ui.open[id] = true;
      selected = `${turn.key}:`;
      save();
      send("openDiffs", { turn: turn.key });
      draw();
    };
    const items = () => messageMenu(turn, canDiff ? openAll : undefined);
    const main = h("button", { onclick: canDiff ? openAll : toggle, "aria-expanded": canDiff ? undefined : String(open), "data-k": k },
      h("span.prompt", {}, oneLine(((details && details.prompt) || turn.label).slice(0, MAX_TITLE_CHARS))),
      h("span.meta", {}, h(turn.agent ? `span.dot.${turn.agent.id}` : "span.dot"),
        h("span.cut", {}, [
          turn.agent ? turn.agent.short : turn.live ? "" : "Your checkpoint",
          sentAt && (sameDay(sentAt, session.startedAt) ? time(sentAt) : when(sentAt)),
          many(turn.files.length, "file"),
        ].filter(Boolean).join(" · "))));
    const sent = details && (details.sent || details.prompt);
    const shortened = turn.label.endsWith("…");
    withTip(main, () => ({
      head: `Message ${turn.n}${details && details.sent ? `: ${turn.label}` : ""}`,
      text: sent || turn.label,
      facts: [
        details && details.cut && ["This message is very long, so its end is not shown here. Open the original message to read it all."],
        !details && shortened && ["Reading the full message…"],
        details && details.trace === "unavailable" && shortened && ["Only the start of this message is known: the agent’s transcript could not be read."],
        canDiff && [`Click to see ${turn.files.length === 1 ? "its diff" : `all ${turn.files.length} diffs in one tab`}`],
        turn.at && [`${turn.live ? "Received" : "Recorded"} ${fullTime(turn.at)}`],
        turn.agent && [`Source: ${turn.agent.name}${turn.sourceSession ? ` session ${turn.sourceSession}` : ""}`],
        turn.key !== CURRENT && [turn.canRestore ? "The files can be restored to how they were after this message." : "The saved copies were deleted, so this can no longer be restored."],
      ],
    }));
    const node = h("section.message", { "data-turn": turn.key },
      h("div.rail", {},
        h(state === "stopped" ? "div.ring.stopped" : "div.ring", {}, state === "running" ? spinner() : null, String(turn.n)),
        h("div.thread")),
      h("div.message-body", {},
        h(selected === `${turn.key}:` ? "div.message-head.on" : "div.message-head", { oncontextmenu: (/** @type {MouseEvent} */ e) => contextMenu(e, items()) },
          main,
          iconButton(open ? "down" : "right", open ? "Collapse message" : "Expand message", toggle, `${k}:fold`, { "aria-expanded": String(open) }),
          menuButton("Message actions", `${k}:menu`, items)),
        state ? stateNode(state, steps) : null,
        open && turn.files.length ? h("div.message-files", {}, ...turn.files.map((/** @type {any} */ f) => fileNode(session, f, turn.key, details))) : null,
        steps.length || turn.usage ? stepsLine(turn, details, id, stepsOpen, k) : null,
        stepsOpen && steps.length ? h("div.steps", {}, ...steps.map((/** @type {any} */ s) => stepNode(turn, s))) : null,
        open && details && details.trace === "unavailable" ? h("p.meta", {}, "The steps are not listed: the agent’s transcript could not be read.") : null,
        open ? h("div.buttons", {},
          ...flowButtons(turn.key, k),
          turn.canRestore ? h("button.btn.tight", { onclick: () => send("restore", { turn: turn.key }), title: "Put the files back to how they were after this message", "data-k": `${k}:restore` }, "Restore…") : null,
          h("span.grow"),
          turn.agent ? iconButton("link", "Open original message", () => send("openSource", { turn: turn.key }), `${k}:source`) : null) : null));
    return node;
  }

  /**
   * @param {any} turn
   * @param {(() => void) | undefined} openAll
   */
  function messageMenu(turn, openAll) {
    const to = { turn: turn.key };
    return [
      openAll && { label: "Open all diffs", run: openAll },
      { label: "Show turn flow", run: () => send("turnFlow", to) },
      { label: "View change flow", run: () => send("changeFlow", to) },
      turn.agent && { label: "Open original message", run: () => send("openSource", to) },
      turn.canRestore && { label: "Restore to this message…", run: () => send("restore", to) },
    ].filter(Boolean);
  }

  /**
   * @param {string} state
   * @param {any[]} steps
   */
  function stateNode(state, steps) {
    if (state === "running") {
      const now = steps.length && steps[steps.length - 1].status === "running" ? steps[steps.length - 1].title : "";
      return h("div.state.is-running", {}, icon("clock", "small"), "In progress", now ? h("span.cut", { title: now }, now) : null);
    }
    return state === "stopped"
      ? h("div.state.is-warn", {}, icon("stopped", "small"), "Stopped")
      : h("div.state.is-good", {}, icon("check", "small"), "Completed");
  }

  /**
   * @param {any} turn
   * @param {any} details
   * @param {string} id
   * @param {boolean} stepsOpen
   * @param {string} k
   */
  function stepsLine(turn, details, id, stepsOpen, k) {
    const steps = details ? details.steps : [];
    /** @param {(s: any) => string} by */
    const tally = (by) => {
      /** @type {Map<string, number>} */
      const counts = new Map();
      steps.forEach((/** @type {any} */ s) => counts.set(by(s), (counts.get(by(s)) || 0) + 1));
      return counts;
    };
    const statuses = tally((s) => s.status);
    const bad = /** @type {(keyof typeof STEP_STATUS)[]} */ (["error", "rejected", "interrupted"]).filter((s) => statuses.get(s));
    const kinds = [...tally((s) => s.kind)].map(([kind, n]) => {
      const names = stepNames(kind);
      return `${n} ${n === 1 ? names[1] : names[2]}`;
    });
    const usage = turn.usage;
    const live = turn.live;
    return h("div", {},
      steps.length ? h(steps.length > 40 ? "div.strip.dense" : "div.strip", { "aria-hidden": "true" },
        ...steps.map((/** @type {any} */ s) => h(`span.${stepClass(s)}`))) : null,
      h("div.steps-line", {},
        steps.length ? h("button", {
          "aria-expanded": String(stepsOpen),
          title: `What the agent did: ${kinds.join(", ")}`,
          "data-k": `${k}:steps`,
          onclick: () => {
            ui.steps[id] = !stepsOpen;
            save();
            draw();
          },
        },
        `${steps.length}${details.truncated ? "+" : ""} ${steps.length === 1 ? "step" : "steps"}${bad.length ? "," : ""}`,
        ...bad.map((s, i) => h(`span.${STEP_STATUS[s][1]}`, {}, `${statuses.get(s)} ${STEP_STATUS[s][0]}${i < bad.length - 1 ? "," : ""}`)),
        icon(stepsOpen ? "down" : "right")) : h("span"),
        usage ? tipButton(h("button.nums", { "aria-label": `Tokens: ${usage.summary}`, "data-k": `${k}:tokens` }, usage.summary), () => ({
          head: `${turn.agent ? `${turn.agent.name} usage` : "Usage"} for this message${live ? " so far" : ""}`,
          facts: [...usage.rows, usage.note && [usage.note]],
        })) : null));
  }

  /** @param {any} step */
  function stepClass(step) {
    const status = STEP_STATUS[/** @type {keyof typeof STEP_STATUS} */ (step.status)];
    return status ? status[1] : `k-${step.kind}`;
  }

  /** @param {string} kind */
  function stepNames(kind) {
    return STEP[/** @type {keyof typeof STEP} */ (kind)] || STEP.other;
  }

  /**
   * @param {any} turn
   * @param {any} step
   * @returns {HTMLElement}
   */
  function stepNode(turn, step) {
    const children = step.steps || [];
    const status = STEP_STATUS[/** @type {keyof typeof STEP_STATUS} */ (step.status)];
    const id = `${turn.key}:${step.id}`;
    const open = subs.has(id);
    const names = stepNames(step.kind);
    const side = [
      children.length ? many(children.length, "step") : "",
      step.added !== undefined ? `+${step.added} −${step.removed}` : "",
      status ? status[0] : "",
    ].filter(Boolean).join(" · ");
    const props = { "data-k": `s:${id}`, "aria-expanded": children.length ? String(open) : undefined };
    const parts = [
      icon(step.kind, stepClass(step), names[0]),
      h("span.cut", {}, step.title),
      side ? h(status ? `span.side.nums.${status[1]}` : "span.side.nums", {}, side) : null,
      children.length ? icon(open ? "down" : "right") : null,
    ];
    const tip = () => ({
      head: `${names[0]} (${step.tool}): ${step.title}`,
      facts: [
        step.note && [step.note],
        status && [`Status: ${status[0]}`],
        step.edited && ["You edited this change before it was applied."],
        ...step.files.map((/** @type {any} */ f) => [`${f.wrote ? "Wrote" : "Read"}: ${f.path}${f.outside ? " (outside the workspace)" : ""}`]),
      ],
      code: step.detail,
    });
    if (children.length) {
      const button = h("button.step", {
        ...props,
        onclick: () => {
          open ? subs.delete(id) : subs.add(id);
          draw();
        },
      }, ...parts);
      withTip(button, tip);
      return h("div", {}, button, open ? h("div.substeps", {}, ...children.map((/** @type {any} */ s) => stepNode(turn, s))) : null);
    }
    if (!step.opens) {
      return tipButton(h("button.step.plain", props, ...parts), tip);
    }
    const button = h("button.step", { ...props, onclick: () => send("openStep", { turn: turn.key, step: step.id }) }, ...parts);
    withTip(button, tip);
    return button;
  }

  // ---- A file ----------------------------------------------------------------------------------------

  /**
   * @param {any} session
   * @param {any} file
   * @param {string | undefined} turn Undefined in the list of all files.
   * @param {any} [details]
   */
  function fileNode(session, file, turn, details) {
    const [letter, word] = CHANGE[/** @type {keyof typeof CHANGE} */ (file.status)];
    const cut = file.path.lastIndexOf("/");
    const id = `${turn || "all"}:${file.path}`;
    const more = (details && details.files[file.path]) || {};
    const added = more.added !== undefined ? more.added : file.added;
    const removed = more.removed !== undefined ? more.removed : file.removed;
    const target = { turn, path: file.path };
    const open = () => {
      selected = id;
      send("openDiff", target);
      draw();
    };
    const revert = () => send("revertFile", target);
    const notes = [
      !turn && file.messages && file.messages.length ? `${file.messages.length === 1 ? "Message" : "Messages"} ${file.messages.join(", ")}` : "",
      file.note || "",
    ].filter(Boolean).join(" · ");
    const title = [
      file.path,
      word,
      more.unexplained && NO_AGENT_EDIT,
      file.reason && `Left alone by a revert: ${file.reason}.`,
      !session.rewindable && GONE,
    ].filter(Boolean).join("\n\n");
    const items = () => [{ label: "Open diff", run: open }, ...(file.canRevert ? [{ label: "Revert file…", run: revert }] : [])];
    return h(selected === id ? "div.row.file.on" : "div.row.file", { oncontextmenu: (/** @type {MouseEvent} */ e) => contextMenu(e, items()) },
      h("button", { onclick: open, title, "data-k": `f:${id}` },
        h("span.path", {},
          h(`span.badge.${file.status}`, { "aria-label": word }, letter),
          h("span.name.cut", {}, file.path.slice(cut + 1)),
          cut > 0 ? h("span.dir.cut", {}, file.path.slice(0, cut)) : null),
        more.unexplained ? h("span.note.is-warn", {}, "No agent edit") : null,
        notes ? h("span.note", {}, notes) : null),
      session.rewindable ? h("span.actions", {},
        iconButton("diff", "Open diff", open, `d:${id}`),
        file.canRevert ? iconButton("undo", "Revert file", revert, `r:${id}`) : null) : null,
      session.rewindable && added !== undefined ? h("span.lines.nums", {}, h("span.plus", {}, `+${added}`), h("span.minus", {}, `−${removed}`)) : null);
  }

  // ---- Tokens and notices ----------------------------------------------------------------------------------

  /** @param {any} usage */
  function usageNodes(usage) {
    const bar = h("span.usage-bar", {}, ...usage.agents.map((/** @type {any} */ a) => {
      const part = h(`span.${a.id}`);
      part.style.flexGrow = String(Math.max(0.01, a.share));
      return part;
    }));
    return [
      h("button.nums", {
        "aria-expanded": String(ui.usage),
        title: "Tokens used in this session",
        "data-k": "usage",
        onclick: () => {
          ui.usage = !ui.usage;
          save();
          draw();
        },
      },
      h("span.usage-line", {}, h("span.total", {}, `${usage.total} tokens`),
        ...usage.agents.map((/** @type {any} */ a) => h("span.agent", {}, h(`span.dot.${a.id}`), `${a.short} ${a.text}`))),
      bar),
      ui.usage ? h("table.nums", {},
        h("tr", {}, h("th"), ...usage.agents.map((/** @type {any} */ a) => h("th", { scope: "col" }, a.name))),
        ...usage.agents[0].rows.map((/** @type {any} */ row, /** @type {number} */ i) =>
          h("tr", {}, h("th", { scope: "row" }, row[0]), ...usage.agents.map((/** @type {any} */ a) => h("td", {}, a.rows[i][1]))))) : null,
      ...(ui.usage ? usage.notes.map((/** @type {string} */ note) => h("p", {}, note)) : []),
    ];
  }

  /** @param {any} next */
  function showNotice(next) {
    clearTimeout(noticeTimer);
    notice = next && { text: next.text, level: next.level, undo: next.undo };
    if (notice && notice.level === "info" && !notice.undo) {
      noticeTimer = setTimeout(() => showNotice(null), NOTICE_MS);
    }
    drawNotice();
  }

  function drawNotice() {
    // The box itself stays, so that screen readers hear what is put in it.
    noticeBox.setAttribute("class", notice ? "notice" : "");
    fill(noticeBox, notice || "", () => notice ? [
      h(notice.level === "warning" ? "span.grow.is-warn" : "span.grow", {}, notice.text),
      notice.undo ? h("button.btn.primary.tight", { onclick: () => { showNotice(null); send("undoNotice"); }, "data-k": "notice-undo" }, "Undo") : null,
      iconButton("close", "Dismiss", () => showNotice(null), "notice-close"),
    ] : []);
  }

  // ---- Questions ----------------------------------------------------------------------------------------------

  /** @param {any} next A question from the extension (with an id), or a choice of messages. */
  function openSheet(next) {
    closeMenu();
    hideTip();
    if (!sheet) {
      beforeSheet = document.activeElement;
    } else if (sheet.id !== undefined && sheet.id !== next.id) {
      vscode.postMessage({ type: "answer", id: sheet.id });
    }
    sheet = next;
    page.inert = true;

    const cancel = h("button.btn", { onclick: () => answer(undefined) }, next.button ? "Cancel" : "Close");
    const confirm = next.button
      ? h(next.danger ? "button.btn.danger" : "button.btn.primary", { onclick: () => answer(input ? input.value : "") }, next.button)
      : null;
    const input = next.input
      ? /** @type {HTMLInputElement} */ (h("input", {
          type: "text",
          "aria-label": next.text,
          placeholder: next.input.placeholder,
          oninput: () => allow(),
          onkeydown: (/** @type {KeyboardEvent} */ e) => {
            if (e.key === "Enter" && !e.isComposing && input && input.value.trim()) {
              e.preventDefault();
              answer(input.value);
            }
          },
        }))
      : null;
    const allow = () => {
      if (input && confirm) {
        /** @type {HTMLButtonElement} */ (confirm).disabled = !input.value.trim();
      }
    };
    if (input) {
      input.value = next.input.value;
      allow();
    }
    const picks = (next.picks || []).map((/** @type {any} */ p) =>
      h("button", { onclick: () => { closeSheet(); send(next.pick, { turn: p.turn }); }, title: p.label }, h("span.cut", {}, p.label), h("span.muted", {}, p.side)));

    const box = h("div.sheet", { role: "dialog", "aria-modal": "true", "aria-label": next.title },
      h("div.sheet-body", {},
        h("div", {}, h("h2", {}, next.title), h("p", {}, next.text)),
        next.groups && next.groups.length ? h("div.groups", {}, ...next.groups.map((/** @type {any} */ g) =>
          h(`div.group.${g.kind}`, {}, icon(/** @type {any} */ ({ write: "undo", delete: "trash", keep: "keep" })[g.kind]),
            h("div.grow", {}, h("div.title", {}, g.title), ...g.lines.map((/** @type {string} */ line) => h("div.line", {}, line)))))) : null,
        picks.length ? h("div.picks", {}, ...picks) : null,
        input,
        next.note ? h("p.note", {}, next.note) : null),
      h("div.answers", {}, cancel, confirm));
    layer.replaceChildren(h("div.scrim", {
      onclick: (/** @type {MouseEvent} */ e) => e.target === e.currentTarget && answer(undefined),
      onkeydown: onSheetKey,
    }, box));
    // Nothing is deleted by pressing Enter on a question that just appeared.
    (input || picks[0] || (next.danger ? cancel : confirm) || cancel).focus();
    if (input) {
      input.select();
    }
  }

  /** @param {KeyboardEvent} e */
  function onSheetKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      answer(undefined);
    } else if (e.key === "Tab") {
      const stops = /** @type {HTMLElement[]} */ ([...layer.querySelectorAll("button:not(:disabled), input")]);
      const last = stops[stops.length - 1];
      if (e.shiftKey ? document.activeElement === stops[0] : document.activeElement === last) {
        e.preventDefault();
        (e.shiftKey ? last : stops[0]).focus();
      }
    }
  }

  /** @param {string | undefined} value Undefined to cancel. */
  function answer(value) {
    const id = sheet && sheet.id;
    closeSheet();
    if (id !== undefined && id !== null) {
      vscode.postMessage({ type: "answer", id, value });
    }
  }

  function closeSheet() {
    sheet = null;
    page.inert = false;
    layer.replaceChildren();
    refocus(beforeSheet);
    beforeSheet = null;
  }

  /** @param {any} was The element that had the keyboard, which may have been drawn again. */
  function refocus(was) {
    const k = was && was.getAttribute && was.getAttribute("data-k");
    const now = was && was.isConnected ? was : k && page.querySelector(`[data-k="${CSS.escape(k)}"]`);
    if (now && now !== document.body) {
      now.focus({ preventScroll: true });
    }
  }

  // ---- Menus ------------------------------------------------------------------------------------------------------

  /** @type {any} */
  let menu = null;

  /**
   * A "⋯" button. `items` and `facts` are called when it is pressed, so the menu is up to date.
   * @param {string} label
   * @param {string} k
   * @param {() => any[]} items
   * @param {() => any[]} [facts]
   */
  function menuButton(label, k, items, facts) {
    const button = iconButton("dots", label, () => {
      if (menu && menu.k === k) {
        closeMenu();
      } else {
        const box = button.getBoundingClientRect();
        openMenu(items(), box, k, facts && facts());
      }
    }, k, { "aria-haspopup": "menu" });
    return button;
  }

  /**
   * @param {MouseEvent} e
   * @param {any[]} items
   */
  function contextMenu(e, items) {
    e.preventDefault();
    openMenu(items, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, "");
  }

  /**
   * @param {any[]} items
   * @param {{ left: number, right: number, top: number, bottom: number }} at
   * @param {string} k
   * @param {any[]} [facts]
   */
  function openMenu(items, at, k, facts) {
    closeMenu();
    hideTip();
    const was = document.activeElement;
    const buttons = items.map((item) =>
      h("button", { role: "menuitem", tabindex: "-1", onclick: () => { closeMenu(true); item.run(); } }, item.label));
    const node = h("div.menu", { role: "menu", onkeydown: (/** @type {KeyboardEvent} */ e) => onMenuKey(e, buttons) },
      facts ? h("dl.menu-facts", {}, ...facts.flatMap(([name, value]) => [h("dt", {}, name), h("dd", {}, value)])) : null,
      ...buttons);
    menu = { node, k, was };
    layer.append(node);
    position(node, at, k ? "end" : "start");
    buttons[0].focus();
  }

  /**
   * @param {KeyboardEvent} e
   * @param {HTMLElement[]} buttons
   */
  function onMenuKey(e, buttons) {
    const i = buttons.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: -1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      buttons[(to + buttons.length) % buttons.length].focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      closeMenu(true);
    }
  }

  /** @param {boolean} [back] Give the keyboard back to where it was. */
  function closeMenu(back) {
    if (menu) {
      const { node, was } = menu;
      menu = null;
      node.remove();
      if (back) {
        refocus(was);
      }
    }
  }

  document.addEventListener("pointerdown", (e) => {
    const target = /** @type {Element} */ (e.target);
    const button = menu && menu.k && target.closest(`[data-k="${CSS.escape(menu.k)}"]`);
    if (menu && !menu.node.contains(target) && !button) {
      closeMenu();
    }
  });
  window.addEventListener("blur", () => closeMenu());
  window.addEventListener("resize", () => {
    closeMenu();
    hideTip();
  });

  // ---- Tips -----------------------------------------------------------------------------------------------------------

  // Two timers, because one tip can be going away while the next is on its way.
  /** @type {any} */
  let tipNextTimer;
  /** @type {any} */
  let tipLeavingTimer;
  /** @type {HTMLElement | null} */
  let tipFor = null;
  // A button is drawn again while the pointer is on it, many times a minute for
  // a message in progress. By its data-k it is still the same one.
  /** The button whose tip is about to be shown. */
  let tipNext = "";
  /** The button that was clicked: its tip stays away until the pointer has left. */
  let tipQuiet = "";
  /** @type {WeakMap<Element, () => any>} */
  const tips = new WeakMap();

  /**
   * Show more about `node` when it is pointed at or reached with the keyboard.
   * @param {HTMLElement} node
   * @param {() => any} build
   */
  function withTip(node, build) {
    const k = node.getAttribute("data-k") || "";
    tips.set(node, build);
    node.addEventListener("mouseenter", () => {
      if (tipQuiet === k || tipNext === k) {
        return;
      }
      tipQuiet = "";
      stopTipNext();
      if (tipFor && tipFor.getAttribute("data-k") === k) {
        stopTipLeaving();
        return;
      }
      tipNext = k;
      tipNextTimer = setTimeout(() => {
        tipNext = "";
        showTipOf(k);
      }, TIP_DELAY_MS);
    });
    node.addEventListener("mouseleave", () => {
      tipQuiet = "";
      stopTipNext();
      hideTipSoon();
    });
    node.addEventListener("focus", () => {
      if (!drawing && node.matches(":focus-visible")) {
        showTip(node, build());
      }
    });
    node.addEventListener("blur", () => {
      if (!drawing) {
        hideTip();
      }
    });
    node.addEventListener("click", () => {
      tipQuiet = k;
      hideTip();
    });
  }

  /** @param {string} k */
  function showTipOf(k) {
    const node = /** @type {HTMLElement | null} */ (page.querySelector(`[data-k="${CSS.escape(k)}"]`));
    const build = node && tips.get(node);
    if (node && build) {
      showTip(node, build());
    } else {
      hideTip();
    }
  }

  /** The button was drawn again: go on showing its tip, at the line that was being read. */
  function keepTip() {
    if (tipLeaving) {
      closeTip();
      return;
    }
    const line = tipText ? tipText.scrollTop : 0;
    showTipOf((tipFor && tipFor.getAttribute("data-k")) || "");
    if (tipText) {
      tipText.scrollTop = line;
    }
  }

  // A button that was drawn again somewhere else does not see the pointer leave.
  document.addEventListener("pointermove", (e) => {
    const on = /** @type {Element} */ (e.target);
    if (tipNext && !on.closest(`[data-k="${CSS.escape(tipNext)}"]`)) {
      stopTipNext();
    }
    if (tipFor && !tipLeaving && !tipFor.contains(on) && !tipBox.contains(on)) {
      hideTipSoon();
    }
  });
  document.addEventListener("mouseleave", () => {
    stopTipNext();
    hideTipSoon();
  });

  /**
   * A button that only shows its tip.
   * @param {HTMLElement} node
   * @param {() => any} build
   */
  function tipButton(node, build) {
    withTip(node, build);
    node.addEventListener("click", () => showTip(node, build()));
    return node;
  }

  /** The part of the tip that scrolls when a message is long. */
  /** @type {HTMLElement | null} */
  let tipText = null;
  /** The tip goes away in a moment, unless the pointer comes back to it. */
  let tipLeaving = false;

  /**
   * @param {HTMLElement} node
   * @param {{ head: string, text?: string, facts: any[], code?: string }} tip
   */
  function showTip(node, tip) {
    if (!node.isConnected || menu || sheet) {
      return;
    }
    stopTipNext();
    stopTipLeaving();
    tipFor = node;
    node.setAttribute("aria-describedby", "tip");
    tipText = tip.text ? h("div.tip-text", {}, tip.text) : null;
    tipBox.replaceChildren(
      h("strong", {}, tip.head),
      ...(tipText ? [tipText] : []),
      ...tip.facts.filter(Boolean).map(([name, value]) =>
        value === undefined ? h("span.tip-note", {}, name) : h("span.fact.nums", {}, h("span", {}, name), h("span", {}, value))),
      ...(tip.code ? [h("pre", {}, tip.code)] : []),
    );
    tipBox.setAttribute("class", tipText ? "tip long" : "tip");
    tipBox.hidden = false;
    tipBox.scrollTop = 0;
    // Never over the button itself: that would be in the way of a click.
    const at = node.getBoundingClientRect();
    const room = Math.max(at.top, window.innerHeight - at.bottom) - 10;
    tipBox.style.maxHeight = "";
    if (tipBox.getBoundingClientRect().height > room) {
      tipBox.style.maxHeight = `${Math.max(room, 60)}px`;
    }
    position(tipBox, at, "start");
  }

  function stopTipNext() {
    clearTimeout(tipNextTimer);
    tipNext = "";
  }

  function stopTipLeaving() {
    clearTimeout(tipLeavingTimer);
    tipLeaving = false;
  }

  function hideTipSoon() {
    if (tipFor && !tipLeaving) {
      tipLeaving = true;
      tipLeavingTimer = setTimeout(closeTip, 150);
    }
  }

  /** Takes away the tip that is shown. One that is on its way still comes. */
  function closeTip() {
    stopTipLeaving();
    if (tipFor) {
      tipFor.removeAttribute("aria-describedby");
      tipFor = null;
      tipBox.hidden = true;
    }
  }

  function hideTip() {
    stopTipNext();
    closeTip();
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideTip();
    }
  });

  /**
   * Put a box below `at`, or above it where there is more room, inside the window.
   * @param {HTMLElement} box
   * @param {{ left: number, right: number, top: number, bottom: number }} at
   * @param {"start" | "end"} align
   */
  function position(box, at, align) {
    const { width, height } = box.getBoundingClientRect();
    const left = align === "end" ? at.right - width : at.left;
    const below = at.bottom + 2;
    const top = below + height <= window.innerHeight - 8 || at.top < height + 10 ? below : at.top - height - 2;
    box.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
  }

  // ---- Small things ------------------------------------------------------------------------------------------------------

  /** @param {number} n @param {string} word */
  function many(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
  }

  /** @param {string} text */
  function oneLine(text) {
    return text.replace(/\s+/g, " ").trim();
  }

  /** @param {number} ms */
  function time(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  /** @param {number} ms */
  function when(ms) {
    return sameDay(ms, Date.now()) ? time(ms) : `${new Date(ms).toLocaleDateString([], { day: "numeric", month: "short" })}, ${time(ms)}`;
  }

  /** The time for today, else the day. @param {number} ms */
  function day(ms) {
    const date = new Date(ms);
    const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
    return sameDay(ms, Date.now()) ? time(ms) : date.toLocaleDateString([], { day: "numeric", month: "short", year });
  }

  /** @param {number} ms */
  function fullTime(ms) {
    return new Date(ms).toLocaleString();
  }

  /** @param {number} a @param {number} b */
  function sameDay(a, b) {
    return new Date(a).toDateString() === new Date(b).toDateString();
  }

  /**
   * @param {string} name
   * @param {string} [classes]
   * @param {string} [label] What it stands for, when no text says so.
   */
  function icon(name, classes, label) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("class", `i-${name}${classes ? ` ${classes}` : ""}`);
    if (label) {
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", label);
    } else {
      svg.setAttribute("aria-hidden", "true");
    }
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICONS[/** @type {keyof typeof ICONS} */ (name)] || ICONS.other);
    svg.append(path);
    return svg;
  }

  function spinner() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 22 22");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M11 1a10 10 0 0 1 10 10");
    svg.append(path);
    return svg;
  }

  /**
   * @param {string} name
   * @param {string} label
   * @param {() => void} run
   * @param {string} k
   * @param {Record<string, string>} [props]
   */
  function iconButton(name, label, run, k, props) {
    return h("button.icon-btn", { "aria-label": label, title: label, onclick: run, "data-k": k, ...props }, icon(name));
  }

  /**
   * Create an element: h("button.btn.primary", { onclick, title }, …children).
   * Children may be nodes, strings (as text), or null.
   * @param {string} spec
   * @param {Record<string, any>} [props]
   * @param {...(Node | string | null | undefined | false)} children
   * @returns {HTMLElement}
   */
  function h(spec, props, ...children) {
    const [tag, ...classes] = spec.split(".");
    const node = document.createElement(tag);
    if (classes.length) {
      node.setAttribute("class", classes.join(" "));
    }
    for (const [name, value] of Object.entries(props || {})) {
      if (value === undefined) {
        continue;
      }
      if (name.startsWith("on")) {
        node.addEventListener(name.slice(2), value);
      } else {
        node.setAttribute(name, value);
      }
    }
    for (const child of children) {
      if (child !== null && child !== undefined && child !== false) {
        node.append(child);
      }
    }
    return node;
  }

  draw();
  vscode.postMessage({ type: "ready" });
})();
