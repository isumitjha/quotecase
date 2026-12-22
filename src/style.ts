// The only stylesheet and the only script, both served by this server: no third-party scripts,
// styles or fonts. Every page works without the script; it only makes highlighting a text
// selection and jumping between timestamps quicker.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f6f5f1; --fg: #1d1c19; --muted: #66615a; --line: #e0dbd0; --card: #fffefb;
  --accent: #2b5fd9; --accent-fg: #fff; --soft: #ebe7dc; --mark: #ffe38a; --ok: #2c7a3f; --warn: #9a5b00; --bad: #a33a32;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141412; --fg: #ebe8e1; --muted: #a29d92; --line: #2e2c28; --card: #1c1b18;
    --accent: #8fb0ff; --accent-fg: #0f1730; --soft: #27251f; --mark: #6b5617; --ok: #7cc98c; --warn: #e3a64a; --bad: #ef8d84;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.55; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 72rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.1rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: .9rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
header.top form.search { display: flex; gap: .3rem; }
header.top form.search input { width: 14rem; }
main { max-width: 72rem; margin: 0 auto; padding: 1.3rem 1rem 3rem; }
footer { max-width: 72rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.55rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1.1rem; margin: 1.7rem 0 .6rem; }
h3 { font-size: 1rem; margin: 1rem 0 .4rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: .9rem 1rem; }
.stack > * + * { margin-top: .8rem; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); }
.split { display: grid; gap: 1.4rem; grid-template-columns: minmax(0, 3fr) minmax(16rem, 2fr); align-items: start; }
@media (max-width: 800px) { .split { grid-template-columns: 1fr; } }
.sticky { position: sticky; top: .6rem; }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
form { margin: 0; }
label { display: block; font-size: .86rem; font-weight: 600; margin: .6rem 0 .2rem; }
label.check { display: flex; gap: .5rem; align-items: center; font-weight: 500; }
input[type=text], input[type=email], input[type=password], input[type=number], input[type=search], input[type=date], input[type=file], select, textarea {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .45rem .55rem;
}
textarea { min-height: 5rem; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  border-radius: 9px; padding: .45rem 1rem; cursor: pointer; text-decoration: none; margin-top: .7rem;
}
button.secondary, .button.secondary { background: transparent; color: var(--accent); }
button.danger { background: var(--bad); border-color: var(--bad); color: #fff; }
button.small, .button.small { padding: .15rem .55rem; font-size: .8rem; margin: 0; }
.error { color: var(--bad); font-weight: 600; }
.notice { border-left: 3px solid var(--accent); padding: .45rem .8rem; background: var(--soft); border-radius: 6px; }
.warning { border-left: 3px solid var(--warn); padding: .45rem .8rem; background: var(--soft); border-radius: 6px; }
code, .key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; overflow-wrap: anywhere; }
.key { display: inline-block; background: var(--soft); border-radius: 6px; padding: .15rem .45rem; user-select: all; }
.table { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; padding: .45rem .65rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: .76rem; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
tr:last-child td { border-bottom: 0; }
.badge { display: inline-block; border-radius: 999px; padding: 0 .5rem; font-size: .74rem; font-weight: 650; border: 1px solid currentColor; white-space: nowrap; }
.s-transcribed, .s-published, .s-active { color: var(--ok); }
.s-queued, .s-transcribing, .s-draft, .s-pending { color: var(--warn); }
.s-failed, .s-expired, .s-revoked { color: var(--bad); }
.tag { display: inline-block; background: var(--soft); border-radius: 6px; padding: 0 .4rem; font-size: .8rem; margin: 0 .2rem .2rem 0; text-decoration: none; color: var(--fg); }
.row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: end; }
.row > * { flex: 1 1 9rem; }
.inline { display: inline; }
.narrow { max-width: 30rem; }
ul.plain { list-style: none; padding: 0; margin: .3rem 0; }
ul.plain li { padding: .25rem 0; }
audio, video { width: 100%; border-radius: 10px; background: #000; }
audio { background: transparent; }
.player { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: .4rem 0; }
.transcript .seg { margin: 0; padding: .3rem .4rem; border-radius: 8px; display: grid; grid-template-columns: 4.2rem minmax(0, 1fr); gap: .4rem; }
.transcript .seg.current { background: var(--soft); }
.transcript .ts { font-family: ui-monospace, Menlo, monospace; font-size: .8rem; color: var(--muted); text-decoration: none; padding-top: .15rem; }
.transcript .sp { display: block; font-size: .78rem; font-weight: 650; color: var(--muted); }
.transcript .t { overflow-wrap: anywhere; }
mark { background: var(--mark); color: inherit; border-radius: 3px; }
blockquote { margin: .3rem 0; padding: .1rem .9rem; border-left: 3px solid var(--accent); }
.quote-meta { font-size: .82rem; color: var(--muted); }
.sel-preview { font-style: italic; }
`;

export const SCRIPT = `"use strict";
(() => {
  const transcript = document.getElementById("transcript");
  const form = document.getElementById("highlight-form");
  const player = document.querySelector("audio, video");
  const lengthTo = (span, node, offset) => {
    const r = document.createRange();
    r.setStart(span, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  };
  const choose = () => {
    const sel = window.getSelection();
    if (!transcript || !form || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const spans = [...transcript.querySelectorAll("[data-seg]")].filter((s) => range.intersectsNode(s));
    if (spans.length === 0) return;
    const first = spans[0];
    const last = spans[spans.length - 1];
    const start = first.contains(range.startContainer) ? lengthTo(first, range.startContainer, range.startOffset) : 0;
    const end = last.contains(range.endContainer) ? lengthTo(last, range.endContainer, range.endOffset) : last.textContent.length;
    const words = spans.map((s, i) => s.textContent.slice(i === 0 ? start : 0, s === last ? end : undefined)).join(" ").replace(/\\s+/g, " ").trim();
    if (words === "") return;
    form.elements.startSegment.value = first.dataset.seg;
    form.elements.startOffset.value = String(start);
    form.elements.endSegment.value = last.dataset.seg;
    form.elements.endOffset.value = String(end);
    form.elements.quote.value = words;
  };
  if (transcript) {
    transcript.addEventListener("mouseup", choose);
    transcript.addEventListener("keyup", choose);
  }
  if (form) {
    // Typing the words by hand means finding them, not using the last selection.
    form.elements.quote.addEventListener("input", () => {
      form.elements.startOffset.value = "";
      form.elements.endSegment.value = "";
      form.elements.endOffset.value = "";
    });
  }
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[data-t]") : null;
    if (!a || !player || a.origin !== location.origin || a.pathname !== location.pathname) return;
    e.preventDefault();
    player.currentTime = Number(a.dataset.t);
    player.play().catch(() => {});
    history.replaceState(null, "", a.href);
  });
  document.querySelector(".seg.current")?.scrollIntoView({ block: "center" });
})();
`;
