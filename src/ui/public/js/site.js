/**
 * Break Glass site (home, how it works, proof, brand): the two scroll scenes (the pane breaks, then seals), line
 * reveals, the drill link's crack flash, and the how-it-works reach board.
 *
 * No imports. The vendored GSAP, ScrollTrigger and Lenis load before this file as their own module scripts and leave
 * globals; if they are missing, every page still reads top to bottom with the pane shown open. Nothing here parses
 * markup from strings (the door's CSP and its tests): elements are made with createElement(NS) and textContent.
 *
 * The pane is CSS 3D: one intact sheet until the strike, then Voronoi shards (one small layer each) that move with
 * transform and opacity only. The cracks are one SVG whose dash offsets grow from the strike point.
 */

const W = window;
const doc = document;
const root = doc.documentElement;
const SVGNS = "http://www.w3.org/2000/svg";
const reduce = W.matchMedia("(prefers-reduced-motion: reduce)").matches;
const gsap = W.gsap;
const ScrollTrigger = W.ScrollTrigger;
const Lenis = W.Lenis;
const motion = !reduce && !!gsap && !!ScrollTrigger;

root.classList.add("js");
if (motion) root.classList.add("has-scene");

/* ---------------- small math ---------------- */
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const seg = (p, a, b) => clamp01((p - a) / (b - a));
const outCubic = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const outExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const inCubic = (t) => t * t * t;
const bell = (t) => Math.sin(Math.PI * clamp01(t));
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------------- Voronoi by half-plane clipping ---------------- */
function clipHalf(poly, px, py, nx, ny) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const da = (a[0] - px) * nx + (a[1] - py) * ny;
    const db = (b[0] - px) * nx + (b[1] - py) * ny;
    if (da <= 0) out.push(a);
    if (da <= 0 !== db <= 0) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}
function voronoiCells(sites, w, h) {
  return sites.map((s, i) => {
    let poly = [[0, 0], [w, 0], [w, h], [0, h]];
    for (let j = 0; j < sites.length && poly.length > 2; j++) {
      if (j === i) continue;
      const o = sites[j];
      poly = clipHalf(poly, (s[0] + o[0]) / 2, (s[1] + o[1]) / 2, o[0] - s[0], o[1] - s[1]);
    }
    return poly;
  });
}
function polyArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[i], r = p[(i + 1) % p.length];
    a += q[0] * r[1] - r[0] * q[1];
  }
  return a / 2;
}
function polyCentroid(p) {
  let x = 0, y = 0, a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[i], r = p[(i + 1) % p.length];
    const c = q[0] * r[1] - r[0] * q[1];
    a += c;
    x += (q[0] + r[0]) * c;
    y += (q[1] + r[1]) * c;
  }
  a /= 2;
  return a ? [x / (6 * a), y / (6 * a)] : p[0];
}
/** Sites on jittered rings around the strike point: spokes that line up across rings become long radial cracks. */
function fractureSites(w, h, sx, sy, rand) {
  const far = Math.max(Math.hypot(sx, sy), Math.hypot(w - sx, sy), Math.hypot(sx, h - sy), Math.hypot(w - sx, h - sy));
  const unit = Math.min(w, h);
  const sites = [];
  const spokes = 11;
  const base = rand() * Math.PI * 2;
  let r = unit * 0.045;
  for (let ring = 0; r < far * 1.25 && ring < 6; ring++) {
    const n = ring === 0 ? 5 : ring === 1 ? 7 : spokes;
    const shift = ring < 2 ? rand() : 0;
    for (let k = 0; k < n; k++) {
      const a = base + (k + shift + (rand() - 0.5) * 0.5) * ((Math.PI * 2) / n);
      const rr = r * (0.8 + rand() * 0.4);
      const x = sx + Math.cos(a) * rr;
      const y = sy + Math.sin(a) * rr;
      if (x > -w * 0.3 && x < w * 1.3 && y > -h * 0.3 && y < h * 1.3) sites.push([x, y]);
    }
    r *= ring < 2 ? 2.0 : 2.15;
  }
  // A band of small pieces along the frame: glass held by a frame breaks there too, and some of it stays put.
  const inset = unit * 0.075;
  const along = (len) => Math.max(3, Math.round(len / (unit * 0.2)));
  for (const [x0, y0, x1, y1, nx, ny] of [[0, 0, w, 0, 0, 1], [w, 0, w, h, -1, 0], [w, h, 0, h, 0, -1], [0, h, 0, 0, 1, 0]]) {
    const n = along(Math.hypot(x1 - x0, y1 - y0));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.25 + rand() * 0.5) / n;
      const d = inset * (0.6 + rand() * 0.8);
      const x = x0 + (x1 - x0) * t + nx * d;
      const y = y0 + (y1 - y0) * t + ny * d;
      if (Math.hypot(x - sx, y - sy) > unit * 0.22) sites.push([x, y]);
    }
  }
  return sites;
}

/* ---------------- the pane ---------------- */
/** Builds and renders one box's pane. mode "open": 0 = intact, 1 = broken open. mode "close": 0 = open, 1 = sealed. */
function Pane(scene, mode) {
  const box = scene.querySelector("[data-box]");
  const win = box.querySelector("[data-window]");
  const pane = box.querySelector("[data-pane]");
  const whole = pane.querySelector("[data-whole]");
  const sheen = pane.querySelector("[data-sheen]");
  const hammer = box.querySelector("[data-hammer]");
  const card = box.querySelector("[data-card]");
  const empty = box.querySelector("[data-empty]");
  const clock = scene.querySelector("[data-clock]");
  const clockEvent = scene.querySelector("[data-clock-event]");
  const cue = scene.querySelector("[data-cue]");
  let g = null;
  let last = -1;
  let clockState = -1;

  const CLOCK = [
    [0.0, "02:00", "Kitchen, 2 a.m."],
    [0.115, "02:00:00.00", "PIN accepted"],
    [0.24, "02:00:00.17", "Ben, Ada and Mom paged"],
    [0.46, "02:00:01.12", "bgx-glass-d-2252 born"],
    [0.6, "02:00:01.49", "Egress locked: api.sprites.dev only"],
  ];

  function el(tag, cls, ns) {
    const e = ns ? doc.createElementNS(SVGNS, tag) : doc.createElement(tag);
    if (cls) e.setAttribute("class", cls);
    return e;
  }

  function strikePoint(w, h) {
    // The hammer swings about its hook; the strike is where the head's tip meets the pane at ~74% of its width.
    const hx = hammer.offsetLeft + hammer.offsetWidth * 0.5;
    const hy = hammer.offsetTop + hammer.offsetHeight * 0.025;
    const tx = ((0.5 - 13) / 26) * hammer.offsetWidth;
    const ty = ((105 - 3) / 120) * hammer.offsetHeight;
    const wx = win.offsetLeft;
    const wy = win.offsetTop;
    const target = wx + w * 0.74;
    let theta = 0;
    for (let a = 0; a < 1.5; a += 0.005) {
      const x = hx + tx * Math.cos(a) - ty * Math.sin(a);
      theta = a;
      if (x <= target) break;
    }
    const sx = hx + tx * Math.cos(theta) - ty * Math.sin(theta) - wx;
    const sy = hy + tx * Math.sin(theta) + ty * Math.cos(theta) - wy;
    return { sx: Math.min(Math.max(sx, w * 0.2), w * 0.86), sy: Math.min(Math.max(sy, h * 0.2), h * 0.86), theta };
  }

  function build() {
    const w = win.clientWidth;
    const h = win.clientHeight;
    if (!w || !h) return;
    // Clear what an earlier build made.
    pane.querySelectorAll(".shard, .pane__cracks, .pane__impact, .pane__flash").forEach((n) => n.remove());
    hammer.style.transform = "";
    box.style.transform = "";
    const { sx, sy, theta } = strikePoint(w, h);
    const rand = mulberry32(2252);
    const cells = voronoiCells(fractureSites(w, h, sx, sy, rand), w, h);
    const area = w * h;
    const persp = parseFloat(getComputedStyle(win).perspective) || 1000;

    // Cracks: every interior cell edge, drawn from its end nearer the strike.
    const cracks = el("svg", "pane__cracks", true);
    cracks.setAttribute("viewBox", `0 0 ${w} ${h}`);
    cracks.setAttribute("preserveAspectRatio", "none");
    const seen = new Set();
    const edges = [];
    const onEdge = (p) => p[0] < 0.5 || p[1] < 0.5 || p[0] > w - 0.5 || p[1] > h - 0.5;
    const far = Math.max(Math.hypot(sx, sy), Math.hypot(w - sx, sy), Math.hypot(sx, h - sy), Math.hypot(w - sx, h - sy));
    let rmax = 1;
    for (const poly of cells) {
      if (poly.length < 3) continue;
      for (let i = 0; i < poly.length; i++) {
        let a = poly[i], b = poly[(i + 1) % poly.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len < 1.5) continue;
        if (onEdge(a) && onEdge(b) && (Math.abs(a[0] - b[0]) < 0.5 || Math.abs(a[1] - b[1]) < 0.5)) continue;
        const k1 = `${Math.round(a[0])},${Math.round(a[1])}`, k2 = `${Math.round(b[0])},${Math.round(b[1])}`;
        const key = k1 < k2 ? k1 + "|" + k2 : k2 + "|" + k1;
        if (seen.has(key)) continue;
        seen.add(key);
        let d0 = Math.hypot(a[0] - sx, a[1] - sy), d1 = Math.hypot(b[0] - sx, b[1] - sy);
        if (d1 < d0) { [a, b] = [b, a]; [d0, d1] = [d1, d0]; }
        const mx = (a[0] + b[0]) / 2 - sx, my = (a[1] + b[1]) / 2 - sy;
        const ml = Math.hypot(mx, my) || 1;
        const radial = Math.abs(((b[0] - a[0]) * mx + (b[1] - a[1]) * my) / (len * ml)) > 0.62;
        // Far from the strike, glass cracks mostly along spokes: leave some rings for the shards to reveal.
        if (!radial && d0 > far * 0.4 && rand() < 0.6) continue;
        const path = el("path", radial ? "is-spoke" : "is-ring", true);
        path.setAttribute("d", `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`);
        path.setAttribute("pathLength", "1");
        cracks.appendChild(path);
        edges.push({ path, d0, d1, len, radial, t: -1 });
        rmax = Math.max(rmax, d1);
      }
    }

    // Shards: one small layer per cell, positioned and turned with transform only.
    const shards = [];
    cells.forEach((poly, i) => {
      if (poly.length < 3) return;
      const a = Math.abs(polyArea(poly));
      if (a < 6) return;
      let bx = Infinity, by = Infinity, ex = -Infinity, ey = -Infinity;
      for (const p of poly) { bx = Math.min(bx, p[0]); by = Math.min(by, p[1]); ex = Math.max(ex, p[0]); ey = Math.max(ey, p[1]); }
      bx = Math.floor(bx); by = Math.floor(by); ex = Math.ceil(ex); ey = Math.ceil(ey);
      const [cx, cy] = polyCentroid(poly);
      const dist = Math.hypot(cx - sx, cy - sy);
      const dn = dist / rmax;
      const ux = dist ? (cx - sx) / dist : Math.cos(i), uy = dist ? (cy - sy) / dist : Math.sin(i);
      const touches = poly.some(onEdge);
      let depth = 0;
      for (const p of poly) depth = Math.max(depth, Math.min(p[0], w - p[0], p[1], h - p[1]));
      const remnant = touches && dn > 0.3 && a < area * 0.06 && depth < Math.min(w, h) * 0.2 && rand() < 0.72;

      const node = el("div", "shard");
      node.style.width = `${ex - bx}px`;
      node.style.height = `${ey - by}px`;
      node.style.transformOrigin = `${(cx - bx).toFixed(1)}px ${(cy - by).toFixed(1)}px`;
      const svg = el("svg", null, true);
      svg.setAttribute("viewBox", `${bx} ${by} ${ex - bx} ${ey - by}`);
      svg.setAttribute("aria-hidden", "true");
      const pts = poly.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      // The sheen is the intact pane's, cut to this shard: a gradient in pane space.
      const gid = `sh-${mode}-${i}`;
      const defs = el("defs", null, true);
      const grad = el("linearGradient", null, true);
      grad.setAttribute("id", gid);
      grad.setAttribute("gradientUnits", "userSpaceOnUse");
      grad.setAttribute("x1", "0"); grad.setAttribute("y1", "0");
      grad.setAttribute("x2", String(w)); grad.setAttribute("y2", String(h * 0.78));
      for (const [o, c, op] of [[0, "#ffffff", 0.17], [0.2, "#ffffff", 0.04], [0.44, "#A9C7CB", 0.08], [0.52, "#ffffff", 0.13], [0.6, "#A9C7CB", 0.06], [1, "#A9C7CB", 0.12]]) {
        const st = el("stop", null, true);
        st.setAttribute("offset", String(o));
        st.setAttribute("stop-color", c);
        st.setAttribute("stop-opacity", String(op));
        grad.appendChild(st);
      }
      defs.appendChild(grad);
      svg.appendChild(defs);
      const base = el("polygon", "shard__fill", true);
      base.setAttribute("points", pts);
      const face = el("polygon", null, true);
      face.setAttribute("points", pts);
      face.setAttribute("fill", `url(#${gid})`);
      const glint = el("polygon", "shard__glint", true);
      glint.setAttribute("points", pts);
      const edge = el("polygon", "shard__edge", true);
      edge.setAttribute("points", pts);
      svg.append(base, face, glint, edge);
      node.appendChild(svg);
      pane.appendChild(node);

      // How this shard leaves: near the strike it goes first, fastest, toward the camera.
      const near = 1 - Math.min(dn, 1);
      const ang = rand() * Math.PI * 2;
      const ax = Math.cos(ang), ay = Math.sin(ang), az = (rand() - 0.5) * 0.6;
      const al = Math.hypot(ax, ay, az);
      shards.push({
        node, glint, edge, bx, by, ux, uy, remnant,
        delay: Math.min(dn, 1) * 0.38,
        spread: (0.35 + rand() * 0.55) * Math.min(w, h) * (0.6 + dn),
        fall: (0.25 + rand() * 0.5) * h * (0.4 + dn),
        z: persp * (0.42 + near * 0.4 + rand() * 0.1),
        ax: ax / al, ay: ay / al, az: az / al,
        rot: (70 + rand() * 210) * (rand() < 0.5 ? -1 : 1),
        phase: rand() * Math.PI * 2,
        // a remnant only loosens in the frame
        rdx: (rand() - 0.5) * 5, rdy: (rand() - 0.2) * 5, rrz: (rand() - 0.5) * 3,
        t: -1,
      });
    });

    const impact = el("div", "pane__impact");
    const flash = el("div", "pane__flash");
    impact.style.left = flash.style.left = `${sx.toFixed(1)}px`;
    impact.style.top = flash.style.top = `${sy.toFixed(1)}px`;
    pane.append(cracks, impact, flash);
    g = { w, h, sx, sy, theta, cracks, edges, shards, rmax, impact, flash, swapped: null };
    last = -1;
  }

  function setCracks(r1, r2) {
    for (const e of g.edges) {
      const t = e.radial ? clamp01((r1 - e.d0) / Math.max(e.d1 - e.d0, 1)) : clamp01((r2 - e.d0) / Math.max(e.len * 0.9, 1));
      if (Math.abs(t - e.t) > 0.004) {
        e.t = t;
        e.path.style.strokeDashoffset = String(1 - t);
      }
    }
  }

  function setShards(q) {
    // q: 0 = flush in the frame, 1 = gone (remnants stay, loosened)
    for (const s of g.shards) {
      const t = clamp01((q - s.delay) / (1 - 0.38));
      if (Math.abs(t - s.t) < 0.0015) continue;
      s.t = t;
      if (s.remnant) {
        const k = outCubic(t);
        s.node.style.transform = `translate3d(${(s.bx + s.rdx * k).toFixed(2)}px,${(s.by + s.rdy * k).toFixed(2)}px,0) rotate(${(s.rrz * k).toFixed(2)}deg)`;
        s.node.style.opacity = "1";
        s.glint.style.opacity = (0.1 * k).toFixed(3);
        s.edge.style.opacity = Math.min(1, t * 4).toFixed(3);
        continue;
      }
      const k = outCubic(t);
      const x = s.bx + s.ux * s.spread * k;
      const y = s.by + s.uy * s.spread * k + s.fall * t * t;
      const z = s.z * t * t;
      const r = s.rot * t;
      s.node.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,${z.toFixed(1)}px) rotate3d(${s.ax.toFixed(3)},${s.ay.toFixed(3)},${s.az.toFixed(3)},${r.toFixed(1)}deg)`;
      // An edge shows once its shard moves; until then the crack overlay draws the only lines.
      s.edge.style.opacity = Math.min(1, t * (mode === "open" ? 7 : 3)).toFixed(3);
      const o = 1 - seg(t, 0.58, 0.94);
      s.node.style.opacity = o.toFixed(3);
      s.node.style.visibility = o <= 0.001 ? "hidden" : "visible";
      const gl = Math.pow(Math.max(0, Math.sin((r * Math.PI) / 180 + s.phase)), 8) * 0.55 * (t > 0 ? 1 : 0);
      s.glint.style.opacity = gl.toFixed(3);
    }
  }

  function swap(broken) {
    if (g.swapped === broken) return;
    g.swapped = broken;
    scene.classList.toggle("is-shattered", broken);
    whole.style.opacity = broken ? "0" : "1";
    sheen.style.opacity = broken ? "0" : "1";
    for (const s of g.shards) s.node.style.visibility = broken ? "visible" : "hidden";
    if (!broken) for (const s of g.shards) s.t = -1;
  }

  function setClock(p) {
    if (!clock) return;
    let i = 0;
    for (let k = 0; k < CLOCK.length; k++) if (p >= CLOCK[k][0]) i = k;
    if (i === clockState) return;
    clockState = i;
    clock.textContent = CLOCK[i][1];
    clockEvent.textContent = CLOCK[i][2];
    scene.classList.toggle("is-struck", i > 0);
  }

  function renderOpen(p) {
    // hammer: wind up and strike, then fall back and settle on its chain
    let th;
    if (p < 0.115) th = g.theta * inCubic(seg(p, 0.03, 0.115));
    else {
      const b = seg(p, 0.115, 0.3);
      th = g.theta * (1 - outCubic(b)) - g.theta * 0.22 * Math.sin(b * Math.PI * 2.2) * (1 - b);
    }
    hammer.style.transform = `rotate(${th.toFixed(4)}rad)`;
    // the box shakes once
    const k = seg(p, 0.115, 0.2);
    const sh = k > 0 && k < 1 ? Math.sin(k * Math.PI * 7) * (1 - k) * 3.2 : 0;
    box.style.transform = sh ? `translate3d(${sh.toFixed(2)}px,${(sh * 0.4).toFixed(2)}px,0)` : "";
    // impact and flash
    const f = seg(p, 0.112, 0.21);
    g.flash.style.opacity = (bell(f) * 0.9).toFixed(3);
    g.flash.style.transform = `scale(${(0.6 + f * 0.6).toFixed(3)})`;
    g.impact.style.opacity = (p >= 0.112 ? 1 - seg(p, 0.33, 0.4) : 0).toFixed(3);
    g.impact.style.transform = `scale(${(0.3 + outExpo(seg(p, 0.112, 0.18)) * 0.7).toFixed(3)})`;
    // cracks run out from the strike: radial ones first, rings after
    const r1 = g.rmax * outCubic(seg(p, 0.115, 0.3));
    const r2 = g.rmax * outCubic(seg(p, 0.14, 0.34));
    setCracks(r1, r2);
    g.cracks.style.opacity = p < 0.112 ? "0" : (1 - seg(p, 0.37, 0.46)).toFixed(3);
    // the pane splits into shards that pass the camera
    swap(p >= 0.34);
    if (p >= 0.34) setShards(seg(p, 0.34, 0.86));
    // the computer is born behind it
    const c = seg(p, 0.44, 0.64);
    card.style.opacity = outCubic(c).toFixed(3);
    card.style.transform = `scale(${(0.94 + 0.06 * outExpo(c)).toFixed(4)})`;
    empty.style.opacity = (1 - seg(p, 0.3, 0.4)).toFixed(3);
    if (cue) cue.style.opacity = (1 - seg(p, 0, 0.05)).toFixed(3);
    setClock(p);
  }

  function renderClose(f) {
    hammer.style.transform = "";
    // the computer is deleted first
    card.classList.toggle("is-deleted", f >= 0.05);
    const c = seg(f, 0.12, 0.3);
    card.style.opacity = (1 - outCubic(c)).toFixed(3);
    card.style.transform = `scale(${(1 - 0.05 * c).toFixed(4)})`;
    // the shards fly back and sit flush
    const q = 1 - seg(f, 0.16, 0.64);
    const sealed = f >= 0.66;
    swap(!sealed);
    if (!sealed) setShards(q);
    // the cracks show where it broke, then close back into the strike point
    const r = g.rmax * (1 - outCubic(seg(f, 0.68, 0.86)));
    setCracks(r, r);
    g.cracks.style.opacity = f < 0.6 ? "0" : (seg(f, 0.6, 0.66) * (1 - seg(f, 0.84, 0.88))).toFixed(3);
    g.flash.style.opacity = "0";
    g.impact.style.opacity = "0";
    // the box is empty again, and the glass catches the light once
    empty.style.opacity = seg(f, 0.8, 0.94).toFixed(3);
    sheen.style.setProperty("--sheen", `${(-140 + 480 * outCubic(seg(f, 0.86, 1))).toFixed(1)}%`);
  }

  function render(p) {
    if (!g) return;
    if (Math.abs(p - last) < 0.0005) return;
    last = p;
    if (mode === "open") renderOpen(p);
    else renderClose(p);
  }

  return {
    build,
    render,
    width: () => win.clientWidth,
    ready: () => !!g,
    /** Draw a resting state without the scroll scene (reduced motion, no GSAP). */
    still(p) { last = -1; render(p); },
  };
}

/* ---------------- scenes ---------------- */
const scenes = [...doc.querySelectorAll("[data-scene]")].map((scene) => ({ scene, mode: scene.dataset.scene, pane: null, st: null }));

function setupScenes() {
  for (const s of scenes) {
    s.pane = Pane(s.scene, s.mode);
    if (!motion) {
      if (s.mode === "open") {
        // Shown broken open: the shards that stay in the frame, and the computer behind them.
        s.scene.classList.add("is-open");
        s.pane.build();
        s.pane.still(1);
      }
      continue;
    }
    s.pane.build();
    s.pane.render(0);
  }
  if (!motion) return;

  const mm = gsap.matchMedia();
  mm.add({ wide: "(min-width: 861px)", narrow: "(max-width: 860px)" }, (ctx) => {
    const { narrow } = ctx.conditions;
    for (const s of scenes) {
      const pin = s.mode === "open" || !narrow;
      const box = s.scene.querySelector("[data-box]");
      s.st = ScrollTrigger.create({
        trigger: pin ? s.scene : box,
        start: pin ? "top top" : "top 78%",
        end: pin ? () => "+=" + Math.round(W.innerHeight * (s.mode === "open" ? 2.3 : 1.6)) : "bottom 30%",
        pin,
        pinSpacing: true,
        invalidateOnRefresh: true,
        onUpdate: (self) => s.pane.render(self.progress),
        onToggle: (self) => s.scene.classList.toggle("is-active", self.isActive),
        onRefresh: (self) => s.pane.render(self.progress),
      });
    }
    return () => { for (const s of scenes) s.st = null; };
  });
}

/* ---------------- reveals ---------------- */
function setupReveals() {
  if (!motion) return;
  const vh = W.innerHeight;
  doc.querySelectorAll("[data-lines]").forEach((el) => {
    if (el.closest(".intro") || el.getBoundingClientRect().top < vh * 0.9) return;
    const spans = el.querySelectorAll(".line > span");
    gsap.set(spans, { yPercent: 108 });
    ScrollTrigger.create({
      trigger: el,
      start: "top 85%",
      once: true,
      onEnter: () => gsap.to(spans, { yPercent: 0, duration: 1.1, ease: "expo.out", stagger: 0.085 }),
    });
  });
  doc.querySelectorAll("[data-reveal]").forEach((el) => {
    if (el.getBoundingClientRect().top < vh * 0.9) return;
    gsap.set(el, { autoAlpha: 0, y: 22 });
    ScrollTrigger.create({
      trigger: el,
      start: "top 85%",
      once: true,
      onEnter: () => gsap.to(el, { autoAlpha: 1, y: 0, duration: 1, ease: "expo.out", delay: 0.08 }),
    });
  });
  doc.querySelectorAll("[data-ring]").forEach((el) => {
    const first = el.firstElementChild;
    if (!first) return;
    ScrollTrigger.create({ trigger: el, start: "top 75%", once: true, onEnter: () => first.classList.add("is-ringing") });
  });
}

/* ---------------- smooth scroll ---------------- */
function setupLenis() {
  if (!motion || !Lenis) return;
  const lenis = new Lenis({ lerp: 0.1, smoothWheel: true });
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((time) => lenis.raf(time * 1000));
  gsap.ticker.lagSmoothing(0);
  W.__lenis = lenis;
}

/* ---------------- the drill link: a short crack flash, then go ---------------- */
function setupDrillLinks() {
  const flash = doc.querySelector("[data-crackflash]");
  const lines = flash && flash.querySelector(".crackflash__lines");
  doc.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[data-drill]") : null;
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (reduce || !flash) return;
    e.preventDefault();
    let x = e.clientX, y = e.clientY;
    if (!x && !y) {
      const r = a.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    flash.style.setProperty("--x", `${x}px`);
    flash.style.setProperty("--y", `${y}px`);
    lines.style.transform = `translate(${x}px, ${y}px) rotate(${Math.round(Math.random() * 360)}deg)`;
    a.classList.add("is-pressed");
    flash.classList.remove("is-on");
    void flash.getBoundingClientRect();
    flash.classList.add("is-on");
    W.setTimeout(() => W.location.assign(a.href), 300);
  });
  // Coming back from the drill (back/forward cache): no leftover flash.
  W.addEventListener("pageshow", () => {
    if (flash) flash.classList.remove("is-on");
    doc.querySelectorAll("a[data-drill].is-pressed").forEach((a) => a.classList.remove("is-pressed"));
  });
}

/* ---------------- how it works: what each computer can reach ---------------- */
function setupReach() {
  const reach = doc.querySelector("[data-reach]");
  if (!reach) return;
  const buttons = [...reach.querySelectorAll("[data-computer]")];
  const live = doc.querySelector("[data-reach-live]");
  let locked = "glass";
  const select = (name) => {
    reach.dataset.selected = name;
    for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.computer === name));
    const b = buttons.find((x) => x.dataset.computer === name);
    if (live && b) live.textContent = b.dataset.summary || "";
  };
  for (const b of buttons) {
    b.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") select(b.dataset.computer); });
    b.addEventListener("focus", () => select(b.dataset.computer));
    b.addEventListener("click", () => { locked = b.dataset.computer; select(locked); });
    b.addEventListener("blur", () => select(locked));
  }
  reach.addEventListener("pointerleave", () => select(locked));
  select(locked);
}

/* ---------------- resize: rebuild the panes when the box changes size ---------------- */
function setupResize() {
  let timer = 0;
  let widths = scenes.map((s) => (s.pane ? s.pane.width() : 0));
  W.addEventListener("resize", () => {
    W.clearTimeout(timer);
    timer = W.setTimeout(() => {
      const now = scenes.map((s) => (s.pane ? s.pane.width() : 0));
      if (now.every((w, i) => w === widths[i])) return;
      widths = now;
      for (const s of scenes) {
        if (!s.pane) continue;
        if (!motion && s.mode !== "open") continue;
        s.pane.build();
        if (motion) s.pane.still(s.st ? s.st.progress : 0);
        else s.pane.still(1);
      }
      if (motion) ScrollTrigger.refresh();
    }, 220);
  });
}

/* ---------------- start ---------------- */
function start() {
  if (motion) gsap.registerPlugin(ScrollTrigger);
  setupLenis();
  setupDrillLinks();
  setupReach();
  if (scenes.length) setupScenes();
  setupReveals();
  setupResize();
  if (motion) {
    ScrollTrigger.sort();
    ScrollTrigger.refresh();
  }
}

if (doc.fonts && doc.fonts.ready) {
  // The box's size depends on the stencil font only through layout of its labels; wait briefly so the first build
  // measures the final layout, but never longer than a frame or two.
  let started = false;
  const go = () => { if (!started) { started = true; start(); } };
  doc.fonts.ready.then(go);
  W.setTimeout(go, 400);
} else {
  start();
}
