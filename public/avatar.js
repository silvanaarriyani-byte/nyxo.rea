/*
 * Nyxo avatar renderer - classic Roblox R6 rig in WebGL, no libraries.
 *
 *  - Stud-correct R6 body: Torso 2x2x1, Arms/Legs 1x2x1 (beveled), rounded Roblox head. The meshes come from
 *    public/models/r6.obj (a Roblox Studio R6 export); if it can't be loaded the old plain boxes are used instead
 *  - Shirts / pants use the standard 585x559 Roblox clothing template layout, T-shirts are a torso-front decal
 *  - Faces are decals on the head's front side
 *  - Accessories are .obj meshes drawn at their own size, centred on the attach point (hats sit on their base); placed by hand with offset / scale / rotation
 *
 *  API
 *    var r = AvatarRenderer.create(canvas);       // interactive renderer on a canvas
 *    r.set(outfit).then(function(){ r.draw(); })  // load textures + meshes
 *    AvatarRenderer.thumb(outfit, {w,h,mode})     // -> Promise<dataURL>  (shared offscreen renderer)
 *    AvatarRenderer.outfit(colors, wornItems)     // build an outfit from API data
 *
 *  v24: CUSTOM effects (uploaded pictures drawn as sprites: static / pulse / spin / rise / orbit / twinkle), movable per item
 *  v23: accessory EFFECTS (glow, neon, rainbow, flicker, pulse, spin, float + fire / sparkles / smoke / frost particles),
 *       outfit.headless (hides the head), outfit.itemOnly (draws just the item, camera fitted to it: catalog pictures)
 */
(function (global) {
  'use strict';

  var DEFAULT_COLORS = { head: '#f5cd30', torso: '#0d69ac', leftArm: '#f5cd30', rightArm: '#f5cd30', leftLeg: '#a4bd47', rightLeg: '#a4bd47' };
  var PALETTE = ['#f2f3f3', '#e5e4df', '#a3a2a5', '#635f62', '#1b2a35', '#c4281c', '#da8541', '#f5cd30', '#fdea8d', '#a4bd47', '#4b974b', '#287f47',
    '#0d69ac', '#6e99ca', '#04afec', '#203a56', '#6b327c', '#e8bac8', '#d7c59a', '#cc8e69', '#a05f35', '#694028', '#ffcc99', '#74869d'];

  /* ---- Roblox classic clothing template (585 x 559): [x, y, w, h] in pixels ---- */
  var TW = 585, TH = 559;
  var UV_TORSO = { top: [231, 8, 128, 64], bottom: [231, 204, 128, 64], right: [165, 74, 64, 128], front: [231, 74, 128, 128], left: [361, 74, 64, 128], back: [427, 74, 128, 128] };
  var UV_RLIMB = { top: [217, 289, 64, 64], bottom: [217, 483, 64, 64], right: [19, 355, 64, 128], back: [85, 355, 64, 128], left: [151, 355, 64, 128], front: [217, 355, 64, 128] };
  var UV_LLIMB = { top: [308, 289, 64, 64], bottom: [308, 483, 64, 64], front: [308, 355, 64, 128], right: [374, 355, 64, 128], back: [440, 355, 64, 128], left: [506, 355, 64, 128] };
  var HEAD_TW = 256, HEAD_TH = 128;
  var UV_HEAD = { front: [0, 0, 128, 128], back: [128, 0, 128, 128], right: [128, 0, 128, 128], left: [128, 0, 128, 128], top: [128, 0, 128, 128], bottom: [128, 0, 128, 128] };

  /* part: size (studs), centre, uv layout, clothing layers */
  var PARTS = [
    { id: 'rightLeg', size: [1, 2, 1], pos: [0.5, 1, 0], uv: UV_RLIMB, layers: ['pants'] },
    { id: 'leftLeg', size: [1, 2, 1], pos: [-0.5, 1, 0], uv: UV_LLIMB, layers: ['pants'] },
    { id: 'torso', size: [2, 2, 1], pos: [0, 3, 0], uv: UV_TORSO, layers: ['pants', 'shirt', 'tshirt'] },
    { id: 'rightArm', size: [1, 2, 1], pos: [1.5, 3, 0], uv: UV_RLIMB, layers: ['shirt'] },
    { id: 'leftArm', size: [1, 2, 1], pos: [-1.5, 3, 0], uv: UV_LLIMB, layers: ['shirt'] },
    { id: 'head', size: [2, 1, 1], pos: [0, 4.5, 0], uv: UV_HEAD, head: true }
  ];

  /* where each accessory type attaches (studs, avatar space; +X = character's right, front = -Z) */
  var ATTACH = {
    'Hat': [0, 5, 0], 'Hair': [0, 5, 0], 'Face Accessory': [0, 4.55, -0.55], 'Neck': [0, 4, 0], 'Shoulder': [1.5, 4, 0],
    'Front': [0, 3, -0.55], 'Back': [0, 3, 0.55], 'Waist': [0, 2, 0], 'Gear': [1.5, 2.4, -0.8],
    'Right Leg': [0.5, 1, 0], 'Left Leg': [-0.5, 1, 0]   // body-part replacements: the matching leg is hidden and the mesh drawn in its place (mesh centred on the leg, feet at y=0)
  };
  /* the rig head is 1.2 studs and round (the box head was 2x1x1), so head accessories shift and shrink a little when it is in use */
  var SHOULDER_Y = 3.5;   // arm pivot: the Roblox shoulder sits half a stud below the top of the torso

  /* ---- emotes (/e wave ...): pose(name, seconds) -> { dy, spin, lean, parts:{ rightArm:{f,o}, leftArm, rightLeg, leftLeg } } in degrees / studs.
   * f swings a limb forward about its shoulder / hip, o swings it outwards. Everything is zero at rest, so easing in = scaling by 0..1. */
  var EMOTE_NAMES = ['wave', 'point', 'cheer', 'laugh', 'dance', 'dance2', 'dance3', 'salute', 'sit'];
  var D2R = Math.PI / 180;
  function emotePose(name, t) {
    var S = Math.sin, a, b;
    switch (name) {
      case 'wave': return { parts: { rightArm: { f: 0, o: 150 + 22 * S(t * 9) } } };
      case 'point': return { parts: { rightArm: { f: 90, o: 0 } } };
      case 'salute': return { parts: { rightArm: { f: 130, o: 38 + 3 * S(t * 3) } } };
      case 'cheer': a = 160 + 10 * S(t * 10); return { dy: Math.abs(S(t * 5)) * 0.5, parts: { rightArm: { f: a, o: 14 }, leftArm: { f: 320 - a, o: 14 } } };
      case 'laugh': return { dy: Math.abs(S(t * 12)) * 0.22, lean: -0.1 * D2R * 60 * (0.5 + 0.5 * S(t * 12)), parts: { rightArm: { f: 50 + 8 * S(t * 12), o: 0 }, leftArm: { f: 50 + 8 * S(t * 12 + 1), o: 0 } } };
      case 'dance': a = S(t * 6); return { dy: Math.abs(a) * 0.3, parts: { rightArm: { f: 110 + 70 * a, o: 14 }, leftArm: { f: 110 - 70 * a, o: 14 }, rightLeg: { f: 18 * a, o: 4 }, leftLeg: { f: -18 * a, o: 4 } } };
      case 'dance2': return { dy: Math.abs(S(t * 6)) * 0.35, spin: t * 3.2, parts: { rightArm: { f: 0, o: 92 }, leftArm: { f: 0, o: 92 }, rightLeg: { f: 0, o: 10 }, leftLeg: { f: 0, o: 10 } } };
      case 'dance3': a = S(t * 5); b = S(t * 10); return { dy: Math.abs(b) * 0.2, lean: 0.18 * a, parts: { rightArm: { f: 165 * (0.5 + 0.5 * a), o: 25 }, leftArm: { f: 165 * (0.5 - 0.5 * a), o: 25 }, rightLeg: { f: 0, o: 16 + 14 * Math.max(0, a) }, leftLeg: { f: 0, o: 16 + 14 * Math.max(0, -a) } } };
      case 'sit': return { dy: -2, parts: { rightLeg: { f: 90, o: 0 }, leftLeg: { f: 90, o: 0 }, rightArm: { f: 20, o: 4 }, leftArm: { f: 20, o: 4 } } };
    }
    return null;
  }
  function emoteAt(name, t) {      // eased pose: blends in over a quarter of a second
    var P = emotePose(name, t); if (!P) return null;
    var k = Math.min(1, t / 0.25); k = k * k * (3 - 2 * k);
    var out = { dy: (P.dy || 0) * (name === 'sit' ? k : 1), spin: (P.spin || 0) * 1, lean: (P.lean || 0) * k, parts: {} };
    Object.keys(P.parts).forEach(function (id) { out.parts[id] = { f: P.parts[id].f * k, o: P.parts[id].o * k }; });
    return out;
  }
  var RIG_URL = '/models/r6.obj';
  var DEFAULT_FACE_URL = '/models/face.png';   // optional: if this file exists it is the default face instead of the drawn smiley
  var RIG_ATTACH_DELTA = { 'Hat': [0, 0.1, 0], 'Hair': [0, 0.1, 0], 'Face Accessory': [0, -0.05, -0.1] };
  var SIT_ON_BASE = { 'Hat': 1, 'Hair': 1 };   // bottom of the mesh sits on the attach point; others are centred

  /* ------------------------------------------------------------ accessory effects */
  var EFFECT_IDS = ['glow', 'neon', 'rainbow', 'flicker', 'pulse', 'spin', 'float', 'fire', 'sparkles', 'smoke', 'frost'];
  function parseFx(a) {
    var fx = { I: Math.max(0.2, Math.min(3, +a.fxI || 1)), color: /^#[0-9a-f]{6}$/i.test(a.fxColor || '') ? a.fxColor : null, any: false };
    (a.effects || []).forEach(function (e) { if (EFFECT_IDS.indexOf(e) >= 0) { fx[e] = true; fx.any = true; } });
    return fx;
  }
  function hash(i, k) { var x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); }
  function fract(x) { return x - Math.floor(x); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function mix3(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]; }
  function xf(m, x, y, z) { return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]; }

  /* ------------------------------------------------------------ matrices (column-major) */
  function ident() { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
  function mul(a, b) {
    var o = new Array(16);
    for (var c = 0; c < 4; c++) for (var r = 0; r < 4; r++) {
      var s = 0; for (var k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
    } return o;
  }
  function trans(x, y, z) { var m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; }
  function scal(x, y, z) { var m = ident(); m[0] = x; m[5] = y; m[10] = z; return m; }
  function rotY(a) { var c = Math.cos(a), s = Math.sin(a), m = ident(); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; }
  function rotZ(a) { var c = Math.cos(a), s = Math.sin(a), m = ident(); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; }
  function rotX(a) { var c = Math.cos(a), s = Math.sin(a), m = ident(); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; }
  function persp(fovy, asp, n, f) {
    var t = 1 / Math.tan(fovy / 2), m = new Array(16).fill(0);
    m[0] = t / asp; m[5] = t; m[10] = (f + n) / (n - f); m[11] = -1; m[14] = 2 * f * n / (n - f); return m;
  }
  function hexRGBA(h) { h = String(h || '#cccccc').replace('#', ''); if (h.length === 3) h = h.replace(/./g, '$&$&'); return [parseInt(h.substr(0, 2), 16) / 255, parseInt(h.substr(2, 2), 16) / 255, parseInt(h.substr(4, 2), 16) / 255, 1]; }

  /* ------------------------------------------------------------ loading helpers */
  var imgCache = {}, objCache = {};
  function loadImage(url) {
    if (!url) return Promise.resolve(null);
    if (!imgCache[url]) imgCache[url] = new Promise(function (ok) {
      var i = new Image(); i.onload = function () { ok(i); }; i.onerror = function () { ok(null); }; i.src = url;
    });
    return imgCache[url];
  }
  function loadOBJ(url) {
    if (!url) return Promise.resolve(null);
    if (!objCache[url]) objCache[url] = fetch(url, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : null; })
      .then(function (t) { return t ? parseOBJ(t) : null; }).catch(function () { return null; });
    return objCache[url];
  }
  function parseOBJ(text) {
    var v = [], vt = [], vn = [], pos = [], uv = [], nrm = [], lines = text.split('\n'), hasN = false;
    function idx(s, len) { var i = parseInt(s, 10); return i < 0 ? len + i : i - 1; }
    for (var li = 0; li < lines.length; li++) {
      var l = lines[li].trim(); if (!l || l[0] === '#') continue;
      var p = l.split(/\s+/), t = p[0];
      if (t === 'v') v.push([+p[1], +p[2], +p[3]]);
      else if (t === 'vt') vt.push([+p[1], +p[2]]);
      else if (t === 'vn') vn.push([+p[1], +p[2], +p[3]]);
      else if (t === 'f' && p.length >= 4) {
        var corners = [];
        for (var k = 1; k < p.length; k++) {
          var q = p[k].split('/');
          corners.push({ v: v[idx(q[0], v.length)], t: q[1] ? vt[idx(q[1], vt.length)] : null, n: q[2] ? vn[idx(q[2], vn.length)] : null });
        }
        for (var j = 1; j < corners.length - 1; j++) {
          var tri = [corners[0], corners[j], corners[j + 1]];
          if (!tri[0].v || !tri[1].v || !tri[2].v) continue;
          var a = tri[0].v, b = tri[1].v, c = tri[2].v;
          var ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
          var fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx, fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
          for (var m = 0; m < 3; m++) {
            var cc = tri[m]; pos.push(cc.v[0], cc.v[1], cc.v[2]);
            uv.push(cc.t ? cc.t[0] : 0, cc.t ? 1 - cc.t[1] : 0);
            if (cc.n) { nrm.push(cc.n[0], cc.n[1], cc.n[2]); hasN = true; } else nrm.push(fx / fl, fy / fl, fz / fl);
          }
        }
      }
    }
    var min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
    for (var i = 0; i < pos.length; i += 3) for (var d = 0; d < 3; d++) { if (pos[i + d] < min[d]) min[d] = pos[i + d]; if (pos[i + d] > max[d]) max[d] = pos[i + d]; }
    if (!pos.length) return null;
    return { pos: new Float32Array(pos), uv: new Float32Array(uv), nrm: new Float32Array(nrm), min: min, max: max };
  }


  /* ------------------------------------------------------------ R6 rig mesh (public/models/r6.obj)
   * The OBJ's own UVs belong to Studio's texture atlas, so they are replaced:
   *  - torso / arms / legs (beveled boxes): UVs are projected per face onto the standard 585x559 clothing template,
   *    bevel strips and corners follow the face they sit next to
   *  - head: the front of the mesh gets the face decal region, everything else the plain head colour
   * Parts are found by size and position (not group names), and every part is recentred on its own origin so it drops
   * into the same PARTS transforms the box rig uses. Returns null if the file isn't a 6-part R6 rig. */
  function parseRig(text) {
    var V = [], N = [], T = [], groups = [], cur = null, lines = text.split('\n'), li, k, j;
    function idx(s, len) { var i = parseInt(s, 10); return i < 0 ? len + i : i - 1; }
    for (li = 0; li < lines.length; li++) {
      var l = lines[li].trim(); if (!l || l[0] === '#') continue;
      var p = l.split(/\s+/), t = p[0];
      if (t === 'v') V.push([+p[1], +p[2], +p[3]]);
      else if (t === 'vn') N.push([+p[1], +p[2], +p[3]]);
      else if (t === 'vt') T.push([+p[1], +p[2]]);
      else if (t === 'g' || t === 'o') { cur = { tris: [] }; groups.push(cur); }
      else if (t === 'f' && p.length >= 4) {
        if (!cur) { cur = { tris: [] }; groups.push(cur); }
        var c = [];
        for (k = 1; k < p.length; k++) { var q = p[k].split('/'); c.push({ v: V[idx(q[0], V.length)], n: q[2] ? N[idx(q[2], N.length)] : null, t: q[1] ? T[idx(q[1], T.length)] || null : null }); }
        for (j = 1; j < c.length - 1; j++) if (c[0].v && c[j].v && c[j + 1].v) cur.tris.push([c[0], c[j], c[j + 1]]);
      }
    }
    groups = groups.filter(function (g) { return g.tris.length; });
    groups.forEach(function (g) {
      var mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
      g.tris.forEach(function (tr) { tr.forEach(function (cc) { for (var d = 0; d < 3; d++) { if (cc.v[d] < mn[d]) mn[d] = cc.v[d]; if (cc.v[d] > mx[d]) mx[d] = cc.v[d]; } }); });
      g.c = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
      g.h = [(mx[0] - mn[0]) / 2, (mx[1] - mn[1]) / 2, (mx[2] - mn[2]) / 2];
    });
    /* Studio exports also include an invisible HumanoidRootPart box sitting exactly on the torso: drop any group whose box
       coincides with a group that has more triangles */
    groups.sort(function (a, b) { return b.tris.length - a.tris.length; });
    groups = groups.filter(function (g, i) {
      for (var o = 0; o < i; o++) {
        var q = groups[o];
        if (Math.abs(q.c[0] - g.c[0]) < 0.05 && Math.abs(q.c[1] - g.c[1]) < 0.05 && Math.abs(q.c[2] - g.c[2]) < 0.05 &&
            Math.abs(q.h[0] - g.h[0]) < 0.05 && Math.abs(q.h[1] - g.h[1]) < 0.05 && Math.abs(q.h[2] - g.h[2]) < 0.05) return false;
      }
      return true;
    });
    if (groups.length !== 6) return null;

    /* who is who: head is highest, torso is the widest of the rest, then arms (level with the torso) and legs (below it); +X = right */
    groups.sort(function (a, b) { return b.c[1] - a.c[1]; });
    var head = groups[0], rest = groups.slice(1);
    rest.sort(function (a, b) { return b.h[0] - a.h[0]; });
    var torso = rest[0], limbs = rest.slice(1);
    var arms = limbs.filter(function (g) { return Math.abs(g.c[1] - torso.c[1]) < 0.5; });
    var legs = limbs.filter(function (g) { return Math.abs(g.c[1] - torso.c[1]) >= 0.5; });
    if (arms.length !== 2 || legs.length !== 2 || head.c[1] <= torso.c[1]) return null;
    function byX(a, b) { return b.c[0] - a.c[0]; }
    arms.sort(byX); legs.sort(byX);

    function geoNormal(tr, g) {
      var a = tr[0].v, b = tr[1].v, d = tr[2].v;
      var ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = d[0] - a[0], wy = d[1] - a[1], wz = d[2] - a[2];
      var n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx], len = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) || 1;
      n = [n[0] / len, n[1] / len, n[2] / len];
      var cen = [(a[0] + b[0] + d[0]) / 3 - g.c[0], (a[1] + b[1] + d[1]) / 3 - g.c[1], (a[2] + b[2] + d[2]) / 3 - g.c[2]];
      if (n[0] * cen[0] + n[1] * cen[1] + n[2] * cen[2] < 0) n = [-n[0], -n[1], -n[2]];   // always outward
      return n;
    }

    /* face of the box a triangle belongs to; z, then x, then y win ties so bevels pick the same face every time */
    function faceOf(n) {
      var an = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])], ax = 2;
      [0, 1].forEach(function (a) { if (an[a] > an[ax] + 1e-3) ax = a; });
      if (ax === 2) return n[2] < 0 ? 'front' : 'back';
      if (ax === 0) return n[0] > 0 ? 'right' : 'left';
      return n[1] > 0 ? 'top' : 'bottom';
    }
    function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
    /* same corner -> template mapping as boxData(), as a function of position */
    function boxUV(face, x, y, z, h, r, tw, th) {
      var a, b;
      if (face === 'front') { a = (h[0] - x) / (2 * h[0]); b = (h[1] - y) / (2 * h[1]); }
      else if (face === 'back') { a = (x + h[0]) / (2 * h[0]); b = (h[1] - y) / (2 * h[1]); }
      else if (face === 'right') { a = (h[2] - z) / (2 * h[2]); b = (h[1] - y) / (2 * h[1]); }
      else if (face === 'left') { a = (z + h[2]) / (2 * h[2]); b = (h[1] - y) / (2 * h[1]); }
      else if (face === 'top') { a = (h[0] - x) / (2 * h[0]); b = (h[2] - z) / (2 * h[2]); }
      else { a = (h[0] - x) / (2 * h[0]); b = (z + h[2]) / (2 * h[2]); }
      return [(r[0] + 0.5 + clamp01(a) * (r[2] - 1)) / tw, (r[1] + 0.5 + clamp01(b) * (r[3] - 1)) / th];   // half-pixel inset: no bleed from the neighbouring region
    }

    /* The head's own UVs are Roblox's native layout for face decals, packed into a corner of Studio's atlas. Normalising them over
       the head's UV island puts a 128x128 face image on the mesh exactly the way Roblox does (front = face, back = one corner texel). */
    function headIsland(g) {
      var u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9, ok = true;
      g.tris.forEach(function (tr) { tr.forEach(function (cc) {
        if (!cc.t) { ok = false; return; }
        if (cc.t[0] < u0) u0 = cc.t[0]; if (cc.t[0] > u1) u1 = cc.t[0]; if (cc.t[1] < v0) v0 = cc.t[1]; if (cc.t[1] > v1) v1 = cc.t[1];
      }); });
      return ok && u1 > u0 && v1 > v0 ? { u0: u0, u1: u1, v0: v0, v1: v1 } : null;
    }
    function bake(g, layout, isHead) {
      var pos = [], nrm = [], uv = [], isl = null;   // head: centred front projection (the OBJ's atlas UVs put the face off-centre)
      g.tris.forEach(function (tr) {
        var gn = geoNormal(tr, g), fn = [0, 0, 0], front = false, face;
        tr.forEach(function (cc) { var n = cc.n || gn; fn[0] += n[0]; fn[1] += n[1]; fn[2] += n[2]; });
        if (isHead) front = fn[2] / 3 < -0.3;
        else face = faceOf(gn);
        tr.forEach(function (cc) {
          var x = cc.v[0] - g.c[0], y = cc.v[1] - g.c[1], z = cc.v[2] - g.c[2], n = cc.n || gn, t;
          if (isHead && isl) t = [0.5 * (cc.t[0] - isl.u0) / (isl.u1 - isl.u0), 1 - (cc.t[1] - isl.v0) / (isl.v1 - isl.v0)];   // face image = left half of the head texture
          else if (isHead) t = front ? [0.5 * clamp01((g.h[0] - x) / (2 * g.h[0])), clamp01((g.h[1] - y) / (2 * g.h[1]))] : [0.75, 0.5];   // front projection, face image = left half of the head texture
          else t = boxUV(face, x, y, z, g.h, layout[face], TW, TH);
          pos.push(x, y, z); nrm.push(n[0], n[1], n[2]); uv.push(t[0], t[1]);
        });
      });
      return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), uv: new Float32Array(uv) };
    }

    return {
      head: bake(head, null, true), torso: bake(torso, UV_TORSO),
      rightArm: bake(arms[0], UV_RLIMB), leftArm: bake(arms[1], UV_LLIMB),
      rightLeg: bake(legs[0], UV_RLIMB), leftLeg: bake(legs[1], UV_LLIMB)
    };
  }
  var rigCache = {};
  function loadRig(url) {
    if (!url) return Promise.resolve(null);
    if (!rigCache[url]) rigCache[url] = fetch(url, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : null; })
      .then(function (t) { var rig = t ? parseRig(t) : null; if (!rig && typeof console !== 'undefined') console.warn('Avatar rig ' + url + ' not usable, falling back to box rig'); return rig; })
      .catch(function () { return null; });
    return rigCache[url];
  }


  /* ------------------------------------------------------------ face images: remove a flat background
   * Face items are often uploaded as catalog-style images with an opaque (usually grey) background, which would paint a
   * grey square on the head. If the four corners are opaque and agree on one colour, everything connected to the border
   * that is close to that colour becomes transparent (soft edge). Faces that are already transparent are left alone. */
  var keyedCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function keyBackground(img) {
    if (!img) return img;
    if (keyedCache && keyedCache.has(img)) return keyedCache.get(img);
    var out = img;
    try {
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      var cx = cv.getContext('2d'); cx.drawImage(img, 0, 0, w, h);
      var d = cx.getImageData(0, 0, w, h), px = d.data;
      var corners = [0, (w - 1) * 4, (h - 1) * w * 4, ((h - 1) * w + w - 1) * 4], r = 0, g = 0, b = 0, ok = true, x, y;
      corners.forEach(function (i) { if (px[i + 3] < 250) ok = false; r += px[i]; g += px[i + 1]; b += px[i + 2]; });
      r /= 4; g /= 4; b /= 4;
      function dist(i) { return Math.abs(px[i] - r) + Math.abs(px[i + 1] - g) + Math.abs(px[i + 2] - b); }
      corners.forEach(function (i) { if (dist(i) > 60) ok = false; });
      if (ok) {
        var TOL = 72, SOFT = 40, seen = new Uint8Array(w * h), stack = [];
        var push = function (px_, py_) {
          if (px_ < 0 || py_ < 0 || px_ >= w || py_ >= h) return;
          var k = py_ * w + px_; if (seen[k]) return; seen[k] = 1;
          if (dist(k * 4) <= TOL + SOFT) stack.push(k);
        };
        for (x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
        for (y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
        while (stack.length) {
          var k = stack.pop(), i = k * 4, dd = dist(i), kx = k % w, ky = (k - kx) / w;
          px[i + 3] = dd <= TOL ? 0 : Math.round(255 * (dd - TOL) / SOFT);
          push(kx + 1, ky); push(kx - 1, ky); push(kx, ky + 1); push(kx, ky - 1);
        }
        cx.putImageData(d, 0, 0); out = cv;
      }
    } catch (e) { out = img; }
    if (keyedCache) keyedCache.set(img, out);
    return out;
  }

  function boxData(hx, hy, hz, uv, tw, th) {
    var F = [
      ['front', [0, 0, -1], [[hx, hy, -hz], [-hx, hy, -hz], [-hx, -hy, -hz], [hx, -hy, -hz]]],
      ['back', [0, 0, 1], [[-hx, hy, hz], [hx, hy, hz], [hx, -hy, hz], [-hx, -hy, hz]]],
      ['right', [1, 0, 0], [[hx, hy, hz], [hx, hy, -hz], [hx, -hy, -hz], [hx, -hy, hz]]],
      ['left', [-1, 0, 0], [[-hx, hy, -hz], [-hx, hy, hz], [-hx, -hy, hz], [-hx, -hy, -hz]]],
      ['top', [0, 1, 0], [[hx, hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [hx, hy, -hz]]],
      ['bottom', [0, -1, 0], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, -hy, hz], [hx, -hy, hz]]]
    ], pos = [], nrm = [], uvs = [], order = [0, 1, 2, 0, 2, 3];
    F.forEach(function (f) {
      var r = uv[f[0]], u0 = r[0] / tw, v0 = r[1] / th, u1 = (r[0] + r[2]) / tw, v1 = (r[1] + r[3]) / th;
      var cuv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      order.forEach(function (k) { var c = f[2][k]; pos.push(c[0], c[1], c[2]); nrm.push(f[1][0], f[1][1], f[1][2]); uvs.push(cuv[k][0], cuv[k][1]); });
    });
    return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), uv: new Float32Array(uvs) };
  }

  /* ------------------------------------------------------------ face decal (procedural default) */
  /* Classic Roblox smile, proportions measured from a reference render of the R6 head: narrow tall eyes close together
   * and high on the face, a wide deep U-shaped smile with up-turned ends sitting low, clear gap between the two. */
  function drawDefaultFace(ctx) {
    ctx.fillStyle = '#000';
    ctx.beginPath(); ctx.ellipse(52.5, 37.1, 3.5, 8.3, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(75.5, 37.1, 3.5, 8.3, 0, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 5.2; ctx.lineCap = 'round'; ctx.strokeStyle = '#000';
    ctx.beginPath(); ctx.arc(64, 75.8, 18.6, 0.02, Math.PI - 0.02); ctx.stroke();
  }

  /* ------------------------------------------------------------ renderer */
  var VS = 'attribute vec3 aPos;attribute vec3 aNrm;attribute vec2 aUV;uniform mat4 uMVP;uniform mat4 uNrm;varying vec2 vUV;varying vec3 vN;varying vec3 vP;' +
    'void main(){gl_Position=uMVP*vec4(aPos,1.0);vUV=aUV;vP=aPos;vN=(uNrm*vec4(aNrm,0.0)).xyz;}';
  var FS = 'precision mediump float;uniform sampler2D uTex;uniform vec4 uColor;uniform float uUseTex;uniform float uGlow;uniform vec3 uGlowCol;uniform float uRainbow;uniform float uT;uniform float uFlick;varying vec2 vUV;varying vec3 vN;varying vec3 vP;' +
    'void main(){vec4 c=uUseTex>0.5?texture2D(uTex,vUV):uColor;if(c.a<0.03)discard;' +
    'float d=max(dot(normalize(vN),normalize(vec3(0.35,0.65,0.75))),0.0);float l=0.52+0.5*d;vec3 col=c.rgb*l;' +
    'if(uRainbow>0.0){vec3 rb=0.5+0.5*cos(6.2831*(uT*0.18+vP.y*0.22+vP.x*0.1+vec3(0.0,0.333,0.667)));col=mix(col,rb*(0.55+0.6*d),uRainbow);}' +
    'if(uGlow>0.0){float rim=pow(1.0-abs(normalize(vN).z),2.0);col+=uGlowCol*uGlow*(0.30+0.9*rim);}' +
    'col*=uFlick;gl_FragColor=vec4(col,c.a);}';
  /* custom-effect sprites: camera-facing textured quads (position + corner + colour + half-size + roll) */
  var SVS = 'attribute vec3 aP;attribute vec2 aK;attribute vec4 aC;attribute float aS;attribute float aR;uniform mat4 uMVP;uniform vec2 uPr;varying vec4 vC;varying vec2 vU;' +
    'void main(){vec4 c=uMVP*vec4(aP,1.0);float cs=cos(aR),sn=sin(aR);vec2 k=vec2(aK.x*cs-aK.y*sn,aK.x*sn+aK.y*cs);c.xy+=k*aS*uPr;gl_Position=c;vC=aC;vU=vec2(aK.x*0.5+0.5,0.5-aK.y*0.5);}';
  var SFS = 'precision mediump float;uniform sampler2D uTex;varying vec4 vC;varying vec2 vU;void main(){vec4 t=texture2D(uTex,vU)*vC;if(t.a<0.01)discard;gl_FragColor=t;}';
  var PVS = 'attribute vec3 aP;attribute vec4 aC;attribute float aS;uniform mat4 uMVP;uniform float uScale;varying vec4 vC;' +
    'void main(){gl_Position=uMVP*vec4(aP,1.0);gl_PointSize=max(1.0,aS*uScale/max(gl_Position.w,0.1));vC=aC;}';
  var PFS = 'precision mediump float;uniform float uKind;varying vec4 vC;' +
    'void main(){vec2 p=gl_PointCoord-0.5;float r=length(p)*2.0;float a;' +
    'if(uKind>0.5){a=pow(max(0.0,1.0-r),2.0)*0.8+(max(0.0,1.0-abs(p.x)*9.0)*max(0.0,1.0-abs(p.y)*2.1)+max(0.0,1.0-abs(p.y)*9.0)*max(0.0,1.0-abs(p.x)*2.1));}' +
    'else{a=pow(max(0.0,1.0-r),1.6);}' +
    'gl_FragColor=vec4(vC.rgb,vC.a*min(a,1.0));}';

  function create(canvas, opts) {
    opts = opts || {};
    var gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true, preserveDrawingBuffer: true }) ||
      canvas.getContext('experimental-webgl', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true });
    if (!gl) return null;

    function sh(type, src) { var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
    var prog = gl.createProgram(); gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    var A = { pos: gl.getAttribLocation(prog, 'aPos'), nrm: gl.getAttribLocation(prog, 'aNrm'), uv: gl.getAttribLocation(prog, 'aUV') };
    var U = { mvp: gl.getUniformLocation(prog, 'uMVP'), nrm: gl.getUniformLocation(prog, 'uNrm'), tex: gl.getUniformLocation(prog, 'uTex'),
      color: gl.getUniformLocation(prog, 'uColor'), useTex: gl.getUniformLocation(prog, 'uUseTex'),
      glow: gl.getUniformLocation(prog, 'uGlow'), glowCol: gl.getUniformLocation(prog, 'uGlowCol'), rainbow: gl.getUniformLocation(prog, 'uRainbow'),
      t: gl.getUniformLocation(prog, 'uT'), flick: gl.getUniformLocation(prog, 'uFlick') };
    /* particle program (fire / sparkles / smoke / frost) - point sprites, attributes pinned to 0..2 so they never clash with the mesh program */
    var pprog = gl.createProgram(); gl.attachShader(pprog, sh(gl.VERTEX_SHADER, PVS)); gl.attachShader(pprog, sh(gl.FRAGMENT_SHADER, PFS));
    gl.bindAttribLocation(pprog, 0, 'aP'); gl.bindAttribLocation(pprog, 1, 'aC'); gl.bindAttribLocation(pprog, 2, 'aS'); gl.linkProgram(pprog);
    var PU = gl.getProgramParameter(pprog, gl.LINK_STATUS) ? { mvp: gl.getUniformLocation(pprog, 'uMVP'), scale: gl.getUniformLocation(pprog, 'uScale'), kind: gl.getUniformLocation(pprog, 'uKind') } : null;
    var pbuf = gl.createBuffer();
    var sprog = gl.createProgram(); gl.attachShader(sprog, sh(gl.VERTEX_SHADER, SVS)); gl.attachShader(sprog, sh(gl.FRAGMENT_SHADER, SFS));
    ['aP', 'aK', 'aC', 'aS', 'aR'].forEach(function (n, i) { gl.bindAttribLocation(sprog, i, n); }); gl.linkProgram(sprog);
    var SU = gl.getProgramParameter(sprog, gl.LINK_STATUS) ? { mvp: gl.getUniformLocation(sprog, 'uMVP'), pr: gl.getUniformLocation(sprog, 'uPr'), tex: gl.getUniformLocation(sprog, 'uTex') } : null;
    var sbuf = gl.createBuffer();
    gl.useProgram(prog);
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    function buf(data) { var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW); return b; }
    function makeMesh(d) { return { p: buf(d.pos), n: buf(d.nrm), u: buf(d.uv), count: d.pos.length / 3 }; }
    function makeTex(source, tile) {
      var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      var pot = function (n) { return n > 0 && (n & (n - 1)) === 0; }, wrap = (tile && pot(source.width) && pot(source.height)) ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      return t;
    }

    /* static body geometry */
    var geo = {};
    PARTS.forEach(function (p) {
      var tw = p.head ? HEAD_TW : TW, th = p.head ? HEAD_TH : TH;
      geo[p.id] = makeMesh(boxData(p.size[0] / 2, p.size[1] / 2, p.size[2] / 2, p.uv, tw, th));
    });

    var rigGeo = null;   // GPU meshes for the OBJ rig once loaded (null = box rig)
    var state = { outfit: null, partTex: {}, acc: [], rig: false, t: 0, animated: false, fit: null, yaw: 0.35, pitch: 0.08, dist: 14.5, ty: 3.1, fov: 30, spin: !!opts.spin, raf: 0, dead: false };
    var accTexCache = {}, accMeshCache = {};

    function freeTextures() { Object.keys(state.partTex).forEach(function (k) { gl.deleteTexture(state.partTex[k]); }); state.partTex = {}; }

    function build(outfit, imgs) {
      freeTextures();
      var colors = Object.assign({}, DEFAULT_COLORS, outfit.colors || {});
      PARTS.forEach(function (p) {
        var cv = document.createElement('canvas'), ctx;
        if (p.head) {
          cv.width = HEAD_TW; cv.height = HEAD_TH; ctx = cv.getContext('2d');
          ctx.fillStyle = colors.head; ctx.fillRect(0, 0, HEAD_TW, HEAD_TH);
          ctx.save(); ctx.beginPath(); ctx.rect(0, 0, 128, 128); ctx.clip();
          if (imgs.face) ctx.drawImage(imgs.face, 0, 0, 128, 128); else drawDefaultFace(ctx);
          ctx.restore();
        } else {
          cv.width = TW; cv.height = TH; ctx = cv.getContext('2d');
          ctx.fillStyle = colors[p.id]; ctx.fillRect(0, 0, TW, TH);
          p.layers.forEach(function (layer) {
            var im = imgs[layer]; if (!im) return;
            if (layer === 'tshirt') { var r = UV_TORSO.front; ctx.drawImage(im, r[0], r[1], r[2], r[3]); }
            else ctx.drawImage(im, 0, 0, TW, TH);
          });
        }
        state.partTex[p.id] = makeTex(cv);
      });
    }

    function accessoryGPU(a, mesh, texImg) {
      var key = a.meshUrl;
      if (!accMeshCache[key]) accMeshCache[key] = makeMesh(mesh);
      var tex = null;
      if (texImg) { if (!accTexCache[a.textureUrl]) accTexCache[a.textureUrl] = makeTex(texImg, true); tex = accTexCache[a.textureUrl]; }
      var off = a.offset || {}, type = a.type || 'Hat', at = ATTACH[type] || ATTACH.Hat;   // no auto-fit: the mesh is drawn at its own size (x scale), placed by hand
      var rd = rigGeo && RIG_ATTACH_DELTA[type]; if (rd) at = [at[0] + rd[0], at[1] + rd[1], at[2] + rd[2]];
      var cx = (mesh.min[0] + mesh.max[0]) / 2, cz = (mesh.min[2] + mesh.max[2]) / 2, cy = SIT_ON_BASE[type] ? mesh.min[1] : (mesh.min[1] + mesh.max[1]) / 2;
      var o = { type: type, mesh: accMeshCache[key], tex: tex, color: hexRGBA(a.color || '#b9bcc2'), fx: parseFx(a), min: mesh.min, max: mesh.max,
        p: { ax: at[0] + (off.x || 0), ay: at[1] + (off.y || 0), az: at[2] + (off.z || 0), s: a.scale > 0 ? a.scale : 1, rot: a.rot || 0, rotX: a.rotX || 0, rotZ: a.rotZ || 0, cx: cx, cy: cy, cz: cz } };
      o.matrix = accMat(o, 0);
      return o;
    }
    /* the accessory's matrix at time t (effects pulse / spin / float change it every frame) */
    function accMat(a, t) {
      var p = a.p, fx = a.fx, I = fx.I, D = Math.PI / 180;
      var s = p.s * (fx.pulse ? 1 + 0.07 * Math.sin(t * 3.2) * I : 1), ry = p.rot * D + (fx.spin ? t * 1.6 * I : 0), dy = fx.float ? 0.14 * Math.sin(t * 2.1) * I : 0;
      return mul(trans(p.ax, p.ay + dy, p.az), mul(rotY(ry), mul(rotX(p.rotX * D), mul(rotZ(p.rotZ * D), mul(scal(s, s, s), trans(-p.cx, -p.cy, -p.cz))))));
    }
    /* world-space box of an accessory (for particles and for fitting the camera to a lone item) */
    function accBox(a, t) {
      var m = accMat(a, t), mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
      for (var i = 0; i < 8; i++) {
        var q = xf(m, i & 1 ? a.max[0] : a.min[0], i & 2 ? a.max[1] : a.min[1], i & 4 ? a.max[2] : a.min[2]);
        for (var d = 0; d < 3; d++) { if (q[d] < mn[d]) mn[d] = q[d]; if (q[d] > mx[d]) mx[d] = q[d]; }
      }
      return { min: mn, max: mx, w: Math.max(mx[0] - mn[0], mx[2] - mn[2]) };
    }
    function fxTint(fx, def) { return fx.color ? hexRGBA(fx.color).slice(0, 3) : def; }
    /* particles for one accessory at time t: [x,y,z, r,g,b,a, size] per point, grouped by blend kind */
    function emit(a, t, out) {
      var fx = a.fx, I = fx.I, b = accBox(a, t), cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2, top = b.max[1], mid = (b.min[1] + b.max[1]) / 2;
      if (a.fxOff) { cx += a.fxOff.x || 0; cz += a.fxOff.z || 0; top += a.fxOff.y || 0; mid += a.fxOff.y || 0; }   // admin moved the effects
      var w = Math.max(0.18, Math.min(1.3, b.w * 0.42)), h = Math.max(0.5, Math.min(2.2, (b.max[1] - b.min[1]) * 0.8 + 0.5)), i, n, ph, k;
      if (fx.fire) {
        var c0 = fxTint(fx, [1, 0.95, 0.55]), c1 = fx.color ? hexRGBA(fx.color).slice(0, 3) : [1, 0.5, 0.08], c2 = fx.color ? mix3(c1, [0, 0, 0], 0.55) : [0.75, 0.1, 0.04];
        n = Math.round(26 * Math.min(2, I));
        for (i = 0; i < n; i++) {
          ph = fract(t * 1.15 + hash(i, 1)); k = 1 - ph * 0.55;
          var c = ph < 0.35 ? mix3(c0, c1, ph / 0.35) : mix3(c1, c2, (ph - 0.35) / 0.65);
          out.add.push(cx + (hash(i, 2) - 0.5) * w * k + Math.sin(t * 5 + i) * 0.04, top - 0.08 + ph * h, cz + (hash(i, 3) - 0.5) * w * k, c[0], c[1], c[2], Math.min(1, (1 - ph) * 1.1), (0.45 + 0.35 * hash(i, 4)) * (1 - ph * 0.7) * (0.7 + w) * (0.7 + 0.3 * I));
        }
      }
      if (fx.sparkles) {
        var sc = fxTint(fx, [1, 0.92, 0.55]); n = Math.round(16 * Math.min(2, I));
        for (i = 0; i < n; i++) {
          ph = fract(t * 0.55 + hash(i, 5)); var tw = Math.sin(ph * Math.PI), ang = hash(i, 6) * 6.283, rr = (0.35 + hash(i, 7) * 0.65) * (b.w * 0.7 + 0.35);
          out.add.push(cx + Math.cos(ang) * rr, mid + (hash(i, 8) - 0.35) * (b.max[1] - b.min[1] + 0.7) + ph * 0.25, cz + Math.sin(ang) * rr, sc[0], sc[1], sc[2], tw, 0.3 * tw * (0.7 + 0.5 * hash(i, 9)) * (0.8 + 0.2 * I));
          out.kindStar = true;
        }
      }
      if (fx.smoke) {
        var smc = fx.color ? mix3(hexRGBA(fx.color).slice(0, 3), [0.2, 0.2, 0.22], 0.5) : [0.38, 0.38, 0.42]; n = Math.round(12 * Math.min(2, I));
        for (i = 0; i < n; i++) {
          ph = fract(t * 0.32 + hash(i, 10));
          out.norm.push(cx + Math.sin(ph * 4 + i) * 0.18 * w + (hash(i, 11) - 0.5) * w * 0.5, top + 0.05 + ph * (h + 0.6), cz + Math.cos(ph * 3 + i) * 0.12 * w + (hash(i, 12) - 0.5) * w * 0.5, smc[0], smc[1], smc[2], 0.42 * (1 - ph) * Math.min(1, ph * 6), (0.35 + ph * 0.8) * (0.7 + w));
        }
      }
      if (fx.frost) {
        var fc = fxTint(fx, [0.85, 0.95, 1]); n = Math.round(26 * Math.min(2, I));
        for (i = 0; i < n; i++) {
          ph = fract(t * 0.22 + hash(i, 13)); var a2 = hash(i, 14) * 6.283, r2 = (0.2 + hash(i, 15) * 0.8) * (b.w * 0.8 + 0.4);
          out.norm.push(cx + Math.cos(a2 + t * 0.4) * r2, top + 0.6 - ph * (b.max[1] - b.min[1] + 1.4), cz + Math.sin(a2 + t * 0.4) * r2, fc[0], fc[1], fc[2], 0.9 * Math.min(1, (1 - ph) * 3), 0.12 + 0.1 * hash(i, 16));
        }
      }
    }
    /* custom (uploaded-picture) effects: motion style comes from the effect, position/size from the item */
    function emitCustom(a, t, sp) {
      var b = accBox(a, t), cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2, mid = (b.min[1] + b.max[1]) / 2, hh = b.max[1] - b.min[1];
      var tint = a.fx && a.fx.color ? hexRGBA(a.fx.color).slice(0, 3) : [1, 1, 1];
      a.cfx.forEach(function (e) {
        var c = e.c, size = (c.size || 0.6) * (c.k || 1), n = Math.max(1, c.count | 0), spd = c.speed || 1, op = c.opacity == null ? 1 : c.opacity, add = c.blend !== 'normal';
        var by = c.anchor === 'top' ? b.max[1] : c.anchor === 'bottom' ? b.min[1] : mid;
        var ox = cx + (c.x || 0), oy = by + (c.y || 0), oz = cz + (c.z || 0), rad = Math.max(0.3, b.w * 0.6 + 0.25), arr = null, i, ph, ang;
        for (i = 0; i < sp.length; i++) if (sp[i].tex === e.tex && sp[i].add === add) { arr = sp[i]; break; }
        if (!arr) { arr = { tex: e.tex, add: add, v: [] }; sp.push(arr); }
        var K = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
        function quad(x, y, z, s, roll, al) {
          if (al <= 0.003) return;
          for (var q = 0; q < 6; q++) arr.v.push(x, y, z, K[q][0], K[q][1], tint[0], tint[1], tint[2], Math.min(1, al), s, roll);
        }
        var m = c.mode || 'static';
        if (m === 'static') quad(ox, oy, oz, size / 2, 0, op);
        else if (m === 'pulse') quad(ox, oy, oz, size / 2 * (1 + 0.2 * Math.sin(t * 3 * spd)), 0, op * (0.8 + 0.2 * Math.sin(t * 3 * spd)));
        else if (m === 'spin') quad(ox, oy, oz, size / 2, t * 1.6 * spd, op);
        else for (i = 0; i < n; i++) {
          if (m === 'rise') {
            ph = fract(t * 0.4 * spd + hash(i, 21));
            quad(ox + (hash(i, 22) - 0.5) * b.w * 0.9 + Math.sin(ph * 5 + i) * 0.05, oy + ph * (hh + 0.8), oz + (hash(i, 27) - 0.5) * b.w * 0.9, size / 2 * (0.6 + 0.4 * (1 - ph)), 0, op * Math.sin(ph * Math.PI));
          } else if (m === 'orbit') {
            ang = t * 0.9 * spd + i / n * 6.2832;
            quad(ox + Math.cos(ang) * rad, oy + Math.sin(ang * 2 + i) * 0.08, oz + Math.sin(ang) * rad, size / 2, 0, op);
          } else {   // twinkle
            ph = fract(t * 0.5 * spd + hash(i, 23)); ang = hash(i, 24) * 6.2832;
            var rr = (0.3 + hash(i, 25) * 0.7) * rad, tw = Math.sin(ph * Math.PI);
            quad(ox + Math.cos(ang) * rr, oy + (hash(i, 26) - 0.5) * (hh + 0.5), oz + Math.sin(ang) * rr, size / 2 * (0.5 + 0.5 * tw), hash(i, 28) * 6.28, op * tw);
          }
        }
      });
    }
    function drawSprites(list, mvp, P) {
      if (!SU || !list.length) return;
      list.forEach(function (e) {
        if (!e.v.length) return;
        var f = new Float32Array(e.v);
        gl.useProgram(sprog); gl.bindBuffer(gl.ARRAY_BUFFER, sbuf); gl.bufferData(gl.ARRAY_BUFFER, f, gl.DYNAMIC_DRAW);
        gl.uniformMatrix4fv(SU.mvp, false, new Float32Array(mvp)); gl.uniform2f(SU.pr, P[0], P[5]);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, e.tex); gl.uniform1i(SU.tex, 0);
        var st = 44;
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, st, 0);
        gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, st, 12);
        gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, st, 20);
        gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, st, 36);
        gl.enableVertexAttribArray(4); gl.vertexAttribPointer(4, 1, gl.FLOAT, false, st, 40);
        gl.blendFunc(gl.SRC_ALPHA, e.add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
        gl.drawArrays(gl.TRIANGLES, 0, f.length / 11);
        gl.depthMask(true); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.disableVertexAttribArray(3); gl.disableVertexAttribArray(4); gl.useProgram(prog);
      });
    }
    function drawParticles(list, mvp, scale, kind, additive) {
      if (!PU || !list.length) return;
      var f = new Float32Array(list.length / 8 * 8); f.set(list);
      gl.useProgram(pprog); gl.bindBuffer(gl.ARRAY_BUFFER, pbuf); gl.bufferData(gl.ARRAY_BUFFER, f, gl.DYNAMIC_DRAW);
      gl.uniformMatrix4fv(PU.mvp, false, new Float32Array(mvp)); gl.uniform1f(PU.scale, scale); gl.uniform1f(PU.kind, kind);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 32, 28);
      gl.blendFunc(gl.SRC_ALPHA, additive ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
      gl.drawArrays(gl.POINTS, 0, list.length / 8);
      gl.depthMask(true); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.useProgram(prog);
    }

    function set(outfit) {
      outfit = outfit || {}; state.outfit = outfit;
      var accs = (outfit.accessories || []).filter(function (a) { return a.meshUrl && !(opts.world && a.type === 'Gear'); });   /* in a game nobody holds gears */
      return Promise.all([
        loadImage(outfit.shirt), loadImage(outfit.pants), loadImage(outfit.tshirt), loadImage(outfit.face || DEFAULT_FACE_URL),
        Promise.all(accs.map(function (a) { return Promise.all([loadOBJ(a.meshUrl), loadImage(a.textureUrl), Promise.all((a.fxCustom || []).map(function (c) { return loadImage(c.url); }))]); })),
        opts.rig === false ? null : loadRig(typeof opts.rig === 'string' ? opts.rig : RIG_URL)
      ]).then(function (r) {
        if (state.dead || state.outfit !== outfit) return;
        if (r[5] && !rigGeo) { rigGeo = {}; PARTS.forEach(function (p) { rigGeo[p.id] = makeMesh(r[5][p.id]); }); }
        state.rig = !!rigGeo;
        build(outfit, { shirt: r[0], pants: r[1], tshirt: r[2], face: keyBackground(r[3]) });
        state.pose = null;
        accs.forEach(function (a) { if (!state.pose && a.type === 'Gear' && a.arm) state.pose = a.arm; });
        state.acc = [];
        accs.forEach(function (a, i) {
          var mesh = r[4][i][0]; if (!mesh) return;
          var ag = accessoryGPU(a, mesh, r[4][i][1]); ag.fxOff = a.fxOff || null;
          ag.cfx = (a.fxCustom || []).map(function (c, k) { var im = r[4][i][2][k]; return im ? { c: c, tex: makeTex(im) } : null; }).filter(Boolean);
          state.acc.push(ag);
        });
        state.animated = state.acc.some(function (a) { return a.fx.any || (a.cfx && a.cfx.length); });
        state.fit = null;
        if (outfit.itemOnly && state.acc.length) {   // camera fitted to the item(s) alone
          var mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
          state.acc.forEach(function (a) {
            var bx = accBox(a, 0), up = (a.fx.fire || a.fx.smoke) ? 1.1 : 0;
            for (var d = 0; d < 3; d++) { mn[d] = Math.min(mn[d], bx.min[d]); mx[d] = Math.max(mx[d], bx.max[d] + (d === 1 ? up : 0)); }
          });
          var ex = [(mx[0] - mn[0]) / 2, (mx[1] - mn[1]) / 2, (mx[2] - mn[2]) / 2], rad = Math.max(0.3, Math.sqrt(ex[0] * ex[0] + ex[1] * ex[1] + ex[2] * ex[2]));
          state.fit = { tx: (mn[0] + mx[0]) / 2, ty: (mn[1] + mx[1]) / 2, tz: (mn[2] + mx[2]) / 2, dist: rad / Math.sin(15 * Math.PI / 180) * 1.12 };
        }
        if (!opts.world) draw();
      });
    }

    function bindMesh(m) {
      gl.bindBuffer(gl.ARRAY_BUFFER, m.p); gl.enableVertexAttribArray(A.pos); gl.vertexAttribPointer(A.pos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.n); gl.enableVertexAttribArray(A.nrm); gl.vertexAttribPointer(A.nrm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.u); gl.enableVertexAttribArray(A.uv); gl.vertexAttribPointer(A.uv, 2, gl.FLOAT, false, 0, 0);
    }

    function draw(view) {
      if (state.dead) return;
      view = view || {};
      var w = canvas.width, h = canvas.height, W = view.world || null;   /* W = { PV, P, rot, model } when the client draws this avatar inside a 3D world */
      gl.useProgram(prog);
      if (!W) { gl.viewport(0, 0, w, h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); }
      if (!state.outfit) return;
      var itemOnly = !!state.outfit.itemOnly, ft = itemOnly && state.fit;
      var t = view.t != null ? view.t : state.t;
      var yaw = view.yaw != null ? view.yaw : state.yaw, pitch = view.pitch != null ? view.pitch : state.pitch;
      var dist = view.dist || (ft ? ft.dist : state.dist), ty = view.ty != null ? view.ty : (ft ? ft.ty : state.ty), fov = (view.fov || state.fov) * Math.PI / 180;
      var tx = ft ? ft.tx : 0, tz = ft ? ft.tz : 0;
      var rot = mul(rotX(pitch), rotY(Math.PI + yaw));
      var V = mul(trans(0, 0, -dist), mul(rot, trans(-tx, -ty, -tz)));
      var P = persp(fov, w / h, 0.5, 80), PV = mul(P, V);
      if (W) { rot = W.rot; P = W.P; PV = W.PV; }
      var sc = state.outfit.scale || {}, bw = sc.w || 1, bh = sc.h || 1, hs = sc.head || 1;
      var B = itemOnly ? ident() : scal(bw, bh, bw);
      var emo = (W && W.emote && !itemOnly && !(W.walk)) ? emoteAt(W.emote.n, W.emote.t) : null;   // /e emote pose
      if (emo && (emo.dy || emo.spin || emo.lean)) B = mul(mul(trans(0, emo.dy || 0, 0), mul(rotY(emo.spin || 0), rotZ(emo.lean || 0))), B);
      if (W && W.model) B = mul(W.model, B);
      var walk = W && W.walk ? W.walk : null;   // { phase, amp }: swings arms and legs
      gl.uniform1i(U.tex, 0); gl.uniformMatrix4fv(U.nrm, false, new Float32Array(rot));
      gl.uniform1f(U.glow, 0); gl.uniform1f(U.rainbow, 0); gl.uniform1f(U.flick, 1); gl.uniform1f(U.t, t); gl.uniform3f(U.glowCol, 1, 1, 1);
      var woman = !!(state.outfit.colors && state.outfit.colors.build === 'woman');
      /* R6 Woman: same rig and meshes, slimmer proportions (narrower torso, thinner arms and legs, arms/legs pulled in so nothing floats) */
      var WM = { torso: [0.86, 0.86, 0], rightArm: [0.76, 0.76, 1], leftArm: [0.76, 0.76, -1], rightLeg: [0.8, 0.84, 0], leftLeg: [0.8, 0.84, 0] };
      if (!itemOnly) PARTS.forEach(function (p0) {
        var wm = woman && WM[p0.id], p = p0, fxs = 1, fzs = 1;
        if (wm) {
          fxs = wm[0]; fzs = wm[1]; var nx = p0.pos[0];
          if (p0.id === 'rightArm' || p0.id === 'leftArm') nx = wm[2] * (0.86 + 0.5 * wm[0]);
          else if (p0.id === 'rightLeg' || p0.id === 'leftLeg') nx = (p0.pos[0] < 0 ? -1 : 1) * 0.5 * wm[0];
          p = { id: p0.id, head: p0.head, pos: [nx, p0.pos[1], p0.pos[2]] };
        }
        if (p.head && state.outfit.headless) return;   // Headless: no head at all
        if ((p.id === 'rightLeg' || p.id === 'leftLeg') && state.acc.some(function (a) { return a.type === (p.id === 'rightLeg' ? 'Right Leg' : 'Left Leg'); })) return;   // replaced by a leg item
        var s = p.head ? hs : 1, py = p.head ? 4 + 0.5 * hs : p.pos[1];
        var M = mul(B, mul(trans(p.pos[0], py, p.pos[2]), scal(s * fxs, s, s * fzs)));
        var pz = state.pose && (p.id === 'rightArm' ? state.pose.r : p.id === 'leftArm' ? state.pose.l : null);
        var sw = walk ? ({ rightArm: 1, leftArm: -1, rightLeg: -1, leftLeg: 1 }[p.id] || 0) * Math.sin(walk.phase) * walk.amp * 0.85 : 0;
        if (sw && !(pz && (pz.f || pz.o))) {
          var pivY = (p.id === 'rightArm' || p.id === 'leftArm') ? SHOULDER_Y : 2;
          M = mul(B, mul(trans(p.pos[0], pivY, 0), mul(rotX(sw), mul(trans(-p.pos[0], -pivY, 0), mul(trans(p.pos[0], p.pos[1], p.pos[2]), scal(s * fxs, s, s * fzs))))));
        }
        if (pz && (pz.f || pz.o)) {   /* arm swings about the shoulder: f = raise forward, o = swing outwards (degrees) */
          var side = p.id === 'rightArm' ? 1 : -1, R = mul(rotZ(side * (pz.o || 0) * Math.PI / 180), rotX((pz.f || 0) * Math.PI / 180));
          M = mul(B, mul(trans(p.pos[0], SHOULDER_Y, 0), mul(R, mul(trans(-p.pos[0], -SHOULDER_Y, 0), mul(trans(p.pos[0], p.pos[1], p.pos[2]), scal(s * fxs, s, s * fzs))))));
        }
        var ep = emo && emo.parts[p.id];
        if (ep && (ep.f || ep.o)) {   /* emote: limb swings about its shoulder (arms) or hip (legs) */
          var isArm = p.id === 'rightArm' || p.id === 'leftArm', eside = (p.id === 'rightArm' || p.id === 'rightLeg') ? 1 : -1, ey = isArm ? SHOULDER_Y : 2;
          var ER = mul(rotZ(eside * (ep.o || 0) * D2R), rotX((ep.f || 0) * D2R));
          M = mul(B, mul(trans(p.pos[0], ey, 0), mul(ER, mul(trans(-p.pos[0], -ey, 0), mul(trans(p.pos[0], p.pos[1], p.pos[2]), scal(s * fxs, s, s * fzs))))));
        }
        gl.uniformMatrix4fv(U.mvp, false, new Float32Array(mul(PV, M)));
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, state.partTex[p.id]); gl.uniform1f(U.useTex, 1);
        var pm = (rigGeo && rigGeo[p.id]) || geo[p.id];
        bindMesh(pm); gl.drawArrays(gl.TRIANGLES, 0, pm.count);
      });
      var parts = { add: [], norm: [], kindStar: false }, sprites = [];
      state.acc.forEach(function (a) {
        var fx = a.fx, I = fx.I, M = mul(B, fx.any ? accMat(a, t) : a.matrix);
        gl.uniformMatrix4fv(U.mvp, false, new Float32Array(mul(PV, M)));
        var glow = (fx.glow ? 0.6 : 0) + (fx.neon ? 1.4 : 0), gc = fx.color ? hexRGBA(fx.color) : (fx.neon ? [0.2, 0.95, 1, 1] : [1, 0.85, 0.5, 1]);
        if (fx.fire && !fx.color) { glow = Math.max(glow, 0.0); }
        gl.uniform1f(U.glow, glow * I); gl.uniform3f(U.glowCol, gc[0], gc[1], gc[2]);
        gl.uniform1f(U.rainbow, fx.rainbow ? Math.min(0.85, 0.55 + 0.15 * I) : 0);
        gl.uniform1f(U.flick, fx.flicker ? 0.62 + 0.38 * (0.5 + 0.5 * Math.sin(t * 23) * Math.sin(t * 7.3 + 1.7)) * (0.6 + 0.4 * I) + 0.2 * (hash(Math.floor(t * 14), 3) - 0.5) : 1);
        if (a.tex) { gl.bindTexture(gl.TEXTURE_2D, a.tex); gl.uniform1f(U.useTex, 1); } else { gl.uniform1f(U.useTex, 0); gl.uniform4fv(U.color, a.color); }
        bindMesh(a.mesh); gl.drawArrays(gl.TRIANGLES, 0, a.mesh.count);
        if (fx.fire || fx.sparkles || fx.smoke || fx.frost) emit(a, t, parts);
        if (a.cfx && a.cfx.length) emitCustom(a, t, sprites);
      });
      gl.uniform1f(U.glow, 0); gl.uniform1f(U.rainbow, 0); gl.uniform1f(U.flick, 1);
      drawSprites(sprites, mul(PV, B), P);
      if (parts.norm.length || parts.add.length) {
        var pmvp = mul(PV, B), pscale = h * 0.5 * P[5];
        drawParticles(parts.norm, pmvp, pscale, 0, false);
        drawParticles(parts.add, pmvp, pscale, parts.kindStar ? 1 : 0, true);
      }
    }

    /* interactive: drag to rotate, wheel to zoom, optional auto-spin */
    var drag = null;
    function down(e) { drag = { x: e.clientX, y: e.clientY, yaw: state.yaw, pitch: state.pitch }; state.spin = false; canvas.setPointerCapture && canvas.setPointerCapture(e.pointerId); }
    function move(e) {
      if (!drag) return;
      state.yaw = drag.yaw + (e.clientX - drag.x) * 0.012;
      state.pitch = Math.max(-0.6, Math.min(0.9, drag.pitch + (e.clientY - drag.y) * 0.006)); draw();
    }
    function up() { drag = null; }
    function wheel(e) { e.preventDefault(); state.dist = Math.max(5, Math.min(24, state.dist + e.deltaY * 0.01)); draw(); }
    function loop() { if (state.dead || opts.world) return; if (state.spin) state.yaw += 0.012; if (state.animated) state.t = performance.now() / 1000; if (state.spin || state.animated) draw(); state.raf = requestAnimationFrame(loop); }
    /* screen <-> avatar-space helpers (used by poseArms): project a point to canvas CSS pixels, and the camera's axes in avatar space */
    function camera() {
      var rot = mul(rotX(state.pitch), rotY(Math.PI + state.yaw));
      var V = mul(trans(0, 0, -state.dist), mul(rot, trans(0, -state.ty, 0)));
      return { rot: rot, PV: mul(persp(state.fov * Math.PI / 180, canvas.width / canvas.height, 0.5, 80), V) };
    }
    function project(x, y, z) {
      var c = camera().PV, b = canvas.getBoundingClientRect();
      var cx = c[0] * x + c[4] * y + c[8] * z + c[12], cy = c[1] * x + c[5] * y + c[9] * z + c[13], cw = c[3] * x + c[7] * y + c[11] * z + c[15];
      return [(cx / cw * 0.5 + 0.5) * b.width, (1 - (cy / cw * 0.5 + 0.5)) * b.height];
    }
    function viewAxes() { var r = camera().rot; return { right: [r[0], r[4], r[8]], up: [r[1], r[5], r[9]], toward: [r[2], r[6], r[10]] }; }
    var api = {
      set: set, draw: draw, state: state, canvas: canvas, project: project, viewAxes: viewAxes,
      interactive: function () {
        canvas.style.touchAction = 'none'; canvas.style.cursor = 'grab';
        canvas.addEventListener('pointerdown', down); canvas.addEventListener('pointermove', move);
        canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up); canvas.addEventListener('wheel', wheel, { passive: false });
        loop(); return api;
      },
      spin: function (on) { state.spin = !!on; },
      destroy: function () {
        state.dead = true; cancelAnimationFrame(state.raf);
        if (opts.world) {   /* in the game every avatar shares the world's GL context: free only this avatar's resources, never lose the context itself */
          try {
            freeTextures(); [accTexCache].forEach(function (c) { Object.keys(c).forEach(function (k) { gl.deleteTexture(c[k]); }); });
            Object.keys(accMeshCache).forEach(function (k) { var m = accMeshCache[k]; gl.deleteBuffer(m.p); gl.deleteBuffer(m.n); gl.deleteBuffer(m.u); });
            gl.deleteBuffer(pbuf); gl.deleteBuffer(sbuf); gl.deleteProgram(prog); gl.deleteProgram(sprog);
          } catch (e) { /* already gone */ }
          return;
        }
        var x = gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext();
      }
    };
    return api;
  }

  /* ------------------------------------------------------------ poseArms: grab an arm in the preview and drag it anywhere
   *   r   = renderer from create()
   *   o   = { get: () => ({r:{f,o}, l:{f,o}}), set: pose => {}, both: () => bool }
   * The arm points at the mouse (as seen from the current camera angle). Hold SHIFT to point it away from the camera instead.
   * f / o are the same two angles the sliders use: direction = (sin(side*o)*cos f, -cos(side*o)*cos f, -sin f). */
  function poseArms(r, o) {
    var on = false, grab = null, cv = r.canvas, D = Math.PI / 180, SH = { r: [1.5, 3.5, 0], l: [-1.5, 3.5, 0] };
    function dirOf(a, side) { var f = ((a && a.f) || 0) * D, s = side * ((a && a.o) || 0) * D; return [Math.sin(s) * Math.cos(f), -Math.cos(s) * Math.cos(f), -Math.sin(f)]; }
    function local(e) { var b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; }
    function segDist(p, a, b) {
      var dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
    }
    function apply(e) {
      var k = grab, sh = SH[k], side = k === 'r' ? 1 : -1, pose = o.get(), ax = r.viewAxes(), S = r.project(sh[0], sh[1], sh[2]), p = local(e);
      var E = r.project(sh[0] + 2 * ax.right[0], sh[1] + 2 * ax.right[1], sh[2] + 2 * ax.right[2]), armPx = Math.max(10, Math.hypot(E[0] - S[0], E[1] - S[1]));
      var u = (p[0] - S[0]) / armPx, v = -(p[1] - S[1]) / armPx, L = Math.hypot(u, v);
      if (L > 1) { u /= L; v /= L; L = 1; }
      var w = Math.sqrt(Math.max(0, 1 - L * L)) * (e.shiftKey ? -1 : 1), d = [0, 1, 2].map(function (i) { return u * ax.right[i] + v * ax.up[i] + w * ax.toward[i]; });
      var f = Math.asin(Math.max(-1, Math.min(1, -d[2]))), prev = pose[k] || {}, ang = Math.cos(f) < 0.03 ? (prev.o || 0) : side * Math.atan2(d[0], -d[1]) / D;
      var np = { f: Math.round(f / D), o: Math.round(ang) }; if (np.o > 180) np.o -= 360; if (np.o < -180) np.o += 360;
      var out = { r: Object.assign({}, pose.r), l: Object.assign({}, pose.l) }; out[k] = np;
      if (o.both && o.both()) out[k === 'r' ? 'l' : 'r'] = { f: np.f, o: np.o };
      o.set(out);
    }
    function down(e) {
      if (!on) return; e.stopImmediatePropagation(); e.preventDefault();
      var pose = o.get(), p = local(e), best = null;
      ['r', 'l'].forEach(function (k) {
        var sh = SH[k], d = dirOf(pose[k], k === 'r' ? 1 : -1), a = r.project(sh[0], sh[1], sh[2]), t = r.project(sh[0] + 2 * d[0], sh[1] + 2 * d[1], sh[2] + 2 * d[2]), dd = segDist(p, a, t);
        if (!best || dd < best.d) best = { k: k, d: dd };
      });
      grab = best.k; r.state.spin = false; if (cv.setPointerCapture) cv.setPointerCapture(e.pointerId); apply(e);
    }
    function move(e) { if (!on || !grab) return; e.stopImmediatePropagation(); apply(e); }
    function up(e) { if (grab) { e.stopImmediatePropagation(); grab = null; } }
    ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'].forEach(function (n, i) { cv.addEventListener(n, [down, move, up, up][i], true); });
    return { toggle: function (v) { on = v == null ? !on : !!v; grab = null; cv.style.cursor = on ? 'crosshair' : 'grab'; return on; }, isOn: function () { return on; } };
  }

  /* ------------------------------------------------------------ shared offscreen renderer for thumbnails */
  var shared = null, queue = Promise.resolve(), thumbCache = {};
  var MODES = { full: { dist: 14.5, ty: 3.1 }, bust: { dist: 6.4, ty: 3.9 }, head: { dist: 4.2, ty: 4.55 } };
  var RIG_HEAD_MODE = { dist: 3.0, ty: 4.5 };
  function thumb(outfit, o) {
    o = o || {}; var w = o.w || 200, h = o.h || 200, mode = MODES[o.mode || 'full'];
    var key = JSON.stringify([outfit, w, h, o.mode, o.yaw]);
    if (thumbCache[key]) return thumbCache[key];
    var p = queue.then(function () {
      if (!shared) { var c = document.createElement('canvas'); shared = create(c); }
      if (!shared) return null;
      shared.canvas.width = w; shared.canvas.height = h;
      return shared.set(outfit).then(function () {
        var m = (o.mode === 'head' && shared.state.rig) ? RIG_HEAD_MODE : mode;   // rig head is 1.2 studs, the box head was 2
        var v = { yaw: o.yaw != null ? o.yaw : 0.3, pitch: 0.06, dist: m.dist, ty: m.ty, t: 0.9 };
        if (outfit.itemOnly) { v.yaw = o.yaw != null ? o.yaw : 0.55; v.pitch = 0.18; v.dist = null; v.ty = null; }   // fitted by set()
        shared.draw(v);
        return shared.canvas.toDataURL('image/png');
      });
    }).catch(function () { return null; });
    queue = p.then(function () { }, function () { });
    thumbCache[key] = p; return p;
  }

  /* build an outfit from API data: colors + worn items (each has type, imageUrl, render{meshUrl,textureUrl,offset,scale,rot,color}) */
  function outfit(colors, worn, opts) {
    var o = { colors: colors || {}, accessories: [], shirt: null, pants: null, tshirt: null, face: null };
    if (opts && opts.itemOnly) o.itemOnly = true;
    (worn || []).forEach(function (it) {
      var t = it.type;
      if (t === 'Headless') o.headless = true;
      else if (t === 'Shirt') o.shirt = it.imageUrl; else if (t === 'Pants') o.pants = it.imageUrl; else if (t === 'T-Shirt') o.tshirt = it.imageUrl; else if (t === 'Face') o.face = it.imageUrl;
      else if (it.render && it.render.meshUrl) {
        o.accessories.push({ type: t, meshUrl: it.render.meshUrl, textureUrl: it.render.textureUrl || null, offset: it.render.offset, scale: it.render.scale, rot: it.render.rot, rotX: it.render.rotX, rotZ: it.render.rotZ, arm: it.render.arm, color: it.render.color, effects: it.render.effects, fxColor: it.render.fxColor, fxI: it.render.fxI, fxCustom: it.render.fxCustom, fxOff: it.render.fxOff });
      }
    });
    return o;
  }

  var supported = (function () { try { var c = document.createElement('canvas'); return !!(c.getContext('webgl') || c.getContext('experimental-webgl')); } catch (e) { return false; } })();
  global.AvatarRenderer = { EMOTES: EMOTE_NAMES, poseArms: poseArms, EFFECT_IDS: EFFECT_IDS, parseRig: parseRig, keyBackground: keyBackground, parseOBJ: parseOBJ, create: create, thumb: thumb, outfit: outfit, supported: supported, PALETTE: PALETTE, DEFAULT_COLORS: DEFAULT_COLORS, ATTACH: ATTACH };
})(window);
