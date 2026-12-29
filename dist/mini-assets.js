/**
 * The mini live page: one card per recent job. Everything from a worker is set
 * with textContent, never as HTML. The API path is relative so the token in the
 * page URL carries over.
 */
export function getMiniHtml() {
    return `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Worker</title>
<style>
:root { color-scheme: dark light; }
body { margin: 0; padding: 8px; font: 13px/1.4 system-ui, sans-serif; }
header { display: flex; justify-content: space-between; margin-bottom: 8px; opacity: .7; }
.card { border: 1px solid #8886; border-left: 4px solid #888; border-radius: 6px; margin-bottom: 8px; padding: 6px 8px; }
.card.ok { border-left-color: #2a9d4b; } .card.quiet { border-left-color: #d9a400; } .card.risk, .card.failed { border-left-color: #d33; }
summary { cursor: pointer; }
.title { font-weight: 600; } .meta, .brief { opacity: .7; }
.now { font-family: ui-monospace, Consolas, monospace; overflow-wrap: anywhere; }
.feed { max-height: 45vh; overflow: auto; margin-top: 6px; border-top: 1px solid #8884; }
.item { white-space: pre-wrap; overflow-wrap: anywhere; padding: 3px 0; }
.thinking { opacity: .65; font-style: italic; }
.tool { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
.error { color: #d33; }
.label { font-size: 11px; font-weight: 600; opacity: .6; text-transform: uppercase; margin-top: 4px; }
.out { opacity: .7; max-height: 8em; overflow: auto; margin: 2px 0 0 18px; }
</style>
</head>
<body>
<header><span id="state">collegamento…</span><a href="./">dashboard completa</a></header>
<main id="jobs"></main>
<script>
"use strict";
var open = {};
var QUIET_SECONDS = 60;

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function span(seconds) {
  var s = Math.max(0, Math.round(seconds));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}

function health(job, now) {
  var running = job.status === "running";
  var silent = running ? (now - Date.parse(job.last_activity_at || job.started_at || job.created_at)) / 1000 : 0;
  var left = job.inactivity_timeout_seconds ? job.inactivity_timeout_seconds - silent : undefined;
  if (job.status === "failed" || job.status === "orphaned") return { css: "failed", icon: "❌", silent: silent };
  if (job.status === "succeeded") return job.denied ? { css: "quiet", icon: "⚠️", silent: silent } : { css: "ok", icon: "✅", silent: silent };
  if (!running) return { css: "", icon: job.status === "queued" ? "⏳" : "⏹", silent: silent };
  if (left !== undefined && left < 60) return { css: "risk", icon: "🔴", silent: silent, left: left };
  if (silent > QUIET_SECONDS) return { css: "quiet", icon: "🟡", silent: silent, left: left };
  return { css: "ok", icon: "🟢", silent: silent };
}

function card(job, now) {
  var h = health(job, now);
  var running = job.status === "running";
  var node = el("details", "card " + h.css);
  node.open = open[job.job_id] === undefined ? running : open[job.job_id];
  var head = el("summary");
  var end = job.finished_at ? Date.parse(job.finished_at) : now;
  head.appendChild(el("span", "title", h.icon + " " + job.role + " · " + (job.provider || "?")));
  head.appendChild(el("span", "meta", "  " + span((end - Date.parse(job.started_at || job.created_at)) / 1000)));
  head.appendChild(el("div", "brief", job.brief));
  if (running) {
    head.appendChild(el("div", "now", job.current ? "in corso: " + job.current : "sta elaborando"));
    var note = "ultima attività " + span(h.silent) + " fa";
    if (h.left !== undefined) note += " · stop per inattività tra " + span(h.left);
    head.appendChild(el("div", "meta", note));
  } else if (job.finished_at) {
    head.appendChild(el("div", "meta", job.status + " · " + span((now - end) / 1000) + " fa"));
  }
  if (job.denied) head.appendChild(el("div", "error", "azioni negate, controlla il risultato: " + job.denied.join("; ")));
  head.addEventListener("click", function () { open[job.job_id] = !node.open; });
  node.appendChild(head);
  var feed = el("div", "feed");
  feed.dataset.job = job.job_id;
  feed.appendChild(el("div", "label", "input"));
  feed.appendChild(el("div", "item", job.input));
  feed.appendChild(el("div", "label", "lavoro"));
  job.feed.forEach(function (item) {
    var mark = item.kind === "thinking" ? "💭 " : item.kind === "tool" ? (item.state === "ERROR" ? "✖ " : item.state === "ACTIVE" ? "▶ " : "✔ ") : "";
    var line = el("div", "item " + item.kind, mark + item.text);
    if (item.output) line.appendChild(el("div", "out", item.output));
    feed.appendChild(line);
  });
  if (job.answer) {
    feed.appendChild(el("div", "label", "risposta finale"));
    feed.appendChild(el("div", "item", job.answer));
  }
  if (job.error) feed.appendChild(el("div", "item error", job.error));
  node.appendChild(feed);
  return node;
}

function render(data) {
  var now = Date.parse(data.now);
  var list = document.getElementById("jobs");
  var scroll = {};
  list.querySelectorAll(".feed").forEach(function (f) {
    if (f.scrollTop + f.clientHeight < f.scrollHeight - 4) scroll[f.dataset.job] = f.scrollTop;
  });
  list.textContent = "";
  data.jobs.forEach(function (job) { list.appendChild(card(job, now)); });
  list.querySelectorAll(".feed").forEach(function (f) {
    f.scrollTop = scroll[f.dataset.job] === undefined ? f.scrollHeight : scroll[f.dataset.job];
  });
  var active = data.jobs.filter(function (j) { return j.status === "running"; });
  var stuck = active.filter(function (j) { return health(j, now).css !== "ok"; }).length;
  document.getElementById("state").textContent = active.length ? active.length + " in corso" : "nessun job in corso";
  document.title = active.length ? (stuck ? "🟡 " + stuck + " in silenzio" : "🟢 " + active.length + " attivi") : "Worker";
}

function poll() {
  fetch("api/live", { cache: "no-store" })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(render)
    .catch(function () {
      document.getElementById("state").textContent = "bridge non raggiungibile (sessione chiusa?)";
      document.title = "⚪ scollegato";
    })
    .then(function () { setTimeout(poll, 1500); });
}
poll();
</script>
</body>
</html>`;
}
//# sourceMappingURL=mini-assets.js.map