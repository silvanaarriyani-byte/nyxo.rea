/* Nyxo game client (2018 style): third-person 3D world, WASD + mouse, multiplayer over WebSocket.
 * Rendering of avatars is done by avatar.js; this file owns the world, physics, camera, network and HUD. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var PLACE = new URLSearchParams(location.search).get('place') || '0';
  var AR = window.AvatarRenderer, canvas = $('gl');

  /* ---------- desktop app bridge + settings (the exe injects window.nyxoDesktop, the website uses localStorage) ---------- */
  var DESK = window.nyxoDesktop || null;
  var SETS = { quality: 'high', sens: 1, fps: false, vflip: true };
  (function () {
    var s = {}; try { s = DESK ? (DESK.settings || {}) : JSON.parse(localStorage.getItem('nyxo.settings') || localStorage.getItem('aqua.settings') || '{}'); } catch (e) { s = {}; }
    if (s.quality === 'low' || s.quality === 'medium' || s.quality === 'high') SETS.quality = s.quality;
    if (+s.sens >= .4 && +s.sens <= 2.5) SETS.sens = +s.sens;
    SETS.fps = !!s.fps; if (s.vflip === false) SETS.vflip = false;
  })();
  function saveSets() { try { if (DESK) DESK.setSettings({ quality: SETS.quality, sens: SETS.sens, fps: SETS.fps, vflip: SETS.vflip }); else localStorage.setItem('nyxo.settings', JSON.stringify(SETS)); } catch (e) { /* storage blocked */ } }
  var CAMFOV = 70, LASTCAM = null, LIGHT = { br: 1, fogE: 900, fog: [.74, .83, .9] };
  function applyLighting(p) {   // Lighting service properties set by game scripts
    var clock = ((+p.ClockTime || 14) % 24 + 24) % 24, day = Math.max(0, Math.sin((clock - 6) / 12 * Math.PI)), br = Math.max(.12, Math.min(2.4, (+p.Brightness || 2) / 2)) * (.32 + .68 * Math.sqrt(day));
    LIGHT.br = br; var fe = +p.FogEnd; LIGHT.fogE = fe > 50 && fe < 900 ? fe : 900; var f = p.FogColor; LIGHT.fog = f && f.r !== undefined && fe < 5000 ? [f.r, f.g, f.b] : [.74 * (.35 + .65 * day), .83 * (.35 + .65 * day), .9 * (.45 + .55 * day)];
    var sky = document.getElementById('sky'); if (sky && !sky.style.backgroundImage) { var a = Math.round(91 * (.15 + .85 * day)), b = Math.round(155 * (.15 + .85 * day)), c = Math.round(213 * (.25 + .75 * day)); sky.style.background = 'linear-gradient(rgb(' + a + ',' + b + ',' + c + ') 0%, rgb(' + Math.round(a + 70) + ',' + Math.round(b + 40) + ',' + Math.round(c + 20) + ') 55%, rgb(' + Math.round(a + 50) + ',' + Math.round(b + 50) + ',' + Math.round(c + 30) + ') 100%)'; }
  }
  var QSCALE = { low: .5, medium: .75, high: 1 };
  function leaveGame() { if (DESK) DESK.leave(); else location.href = '/'; }
  var BACK = DESK ? '<a data-leave="1">Back to launcher</a>' : '<a href="/">Back to Nyxo</a>';
  $('load').addEventListener('click', function (e) { if (e.target && e.target.getAttribute && e.target.getAttribute('data-leave')) leaveGame(); });

  /* ---------- tiny matrix library (column-major, like WebGL) ---------- */
  function ident() { return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); }
  function mul(a, b) { var r = new Float32Array(16); for (var c = 0; c < 4; c++) for (var w = 0; w < 4; w++) r[c * 4 + w] = a[w] * b[c * 4] + a[4 + w] * b[c * 4 + 1] + a[8 + w] * b[c * 4 + 2] + a[12 + w] * b[c * 4 + 3]; return r; }
  function trans(x, y, z) { var m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; }
  function rotY(a) { var m = ident(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; }
  function persp(fov, asp, n, f) { var t = 1 / Math.tan(fov / 2), m = new Float32Array(16); m[0] = t / asp; m[5] = t; m[10] = (f + n) / (n - f); m[11] = -1; m[14] = 2 * f * n / (n - f); return m; }
  function norm(v) { var l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function lookAt(e, t) {                      // returns { V, rot } - rot is the rotation-only part (used for lighting)
    var z = norm([e[0] - t[0], e[1] - t[1], e[2] - t[2]]), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    var rot = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, 0, 0, 0, 1]);
    return { V: mul(rot, trans(-e[0], -e[1], -e[2])), rot: rot };
  }

  /* ---------- screens ---------- */
  function fatal(html) { $('spin').style.display = 'none'; $('ltxt').innerHTML = html; $('load').classList.remove('off'); }
  function showLoad(text) { $('spin').style.display = ''; $('ltxt').textContent = text; $('load').classList.remove('off'); }
  if (!AR || !AR.supported) return fatal('Your ' + (DESK ? 'graphics driver' : 'browser') + ' has WebGL turned off, so Nyxo cannot draw the 3D world.<br>Turn on hardware acceleration' + (DESK ? ' / update your graphics driver' : ' and reload') + '.<br>' + BACK);

  /* ---------- WebGL world renderer: ground, blocks, shadows ---------- */
  var gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: true, preserveDrawingBuffer: false });
  if (!gl) return fatal('Could not start WebGL.');
  var VS = 'attribute vec3 aPos,aNrm;uniform mat4 uPV,uM;uniform mat3 uNM;varying vec3 vN,vW,vL,vWN;void main(){vec4 w=uM*vec4(aPos,1.);vW=w.xyz;vN=aNrm;vWN=uNM*aNrm;vL=aPos;gl_Position=uPV*w;}';
  var FS = 'precision mediump float;varying vec3 vN,vW,vL,vWN;uniform vec3 uCol,uCam,uSize;uniform float uKind,uTexMode,uFace,uAlpha,uBr,uFogE;uniform vec3 uFogC;uniform sampler2D uTex;' +
    'void main(){vec3 L=normalize(vec3(.45,.85,.3));float d=max(dot(normalize(vWN),L),0.);vec3 c=uCol*(.52+.55*d);' +
    'if(uKind>1.5){float r=length(vW.xz-uCam.xz);if(r>1.)discard;gl_FragColor=vec4(0.,0.,0.,.34*(1.-r*r));return;}' +
    'if(uKind>.5&&vN.y>.5){vec2 f=fract(vW.xz);float q=length(f-.5);c*=1.+.11*smoothstep(.36,.3,q)-.07*smoothstep(.3,.42,q);}' +
    'float fid=vN.y>.5?1.:vN.y<-.5?4.:vN.x>.5?0.:vN.x<-.5?3.:vN.z>.5?2.:5.;if(uTexMode>.5&&(uFace<0.||abs(uFace-fid)<.5)){vec3 a=abs(vN);vec2 uv=a.y>.5?vec2(vL.x+.5,vL.z+.5):a.x>.5?vec2(vL.z+.5,.5-vL.y):vec2(vL.x+.5,.5-vL.y);vec2 sz=a.y>.5?uSize.xz:a.x>.5?uSize.zy:uSize.xy;if(uTexMode>1.5)uv=uv*sz/8.;vec4 t=texture2D(uTex,uv);c=mix(c,t.rgb*(.62+.5*d),t.a);}' +
    'float fog=smoothstep(uFogE*.29,uFogE,length(vW-uCam));c=mix(c*uBr,uFogC,fog);gl_FragColor=vec4(c,uAlpha);}';
  function shader(t, src) { var s = gl.createShader(t); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
  var prog = gl.createProgram(); gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FS));
  gl.bindAttribLocation(prog, 0, 'aPos'); gl.bindAttribLocation(prog, 1, 'aNrm'); gl.linkProgram(prog);
  var UL = {}; ['uBr', 'uFogE', 'uFogC', 'uPV', 'uM', 'uNM', 'uAlpha', 'uCol', 'uCam', 'uKind', 'uSize', 'uTexMode', 'uTex', 'uFace'].forEach(function (n) { UL[n] = gl.getUniformLocation(prog, n); });
  var cubeBuf = (function () {   // unit cube, 36 verts, interleaved pos+normal
    var f = [[[0, 0, 1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], [[0, 0, -1], [1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]],
      [[0, 1, 0], [-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], [[0, -1, 0], [-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]],
      [[1, 0, 0], [1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], [[-1, 0, 0], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]]], d = [];
    f.forEach(function (q) { [1, 2, 3, 1, 3, 4].forEach(function (i) { d.push(q[i][0] / 2, q[i][1] / 2, q[i][2] / 2, q[0][0], q[0][1], q[0][2]); }); });
    var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(d), gl.STATIC_DRAW); return b;
  })();
  function box(PV, cam, x, y, z, w, h, d, col, kind, tex) {   // centre x,y,z and size w,h,d; tex = { gl texture, mode } for textured map blocks
    var M = ident(); M[0] = w; M[5] = h; M[10] = d; M[12] = x; M[13] = y; M[14] = z;
    if (tex) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex.t); gl.uniform1i(UL.uTex, 0); gl.uniform3f(UL.uSize, w, h, d); gl.uniform1f(UL.uTexMode, tex.mode); gl.uniform1f(UL.uFace, tex.face); } else gl.uniform1f(UL.uTexMode, 0);
    gl.uniformMatrix3fv(UL.uNM, false, I3); gl.uniform1f(UL.uAlpha, 1);
    gl.uniformMatrix4fv(UL.uM, false, M); gl.uniform3f(UL.uCol, col[0], col[1], col[2]); gl.uniform1f(UL.uKind, kind || 0); gl.drawArrays(gl.TRIANGLES, 0, 36);
  }
  var I3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  /* ---- extra part shapes: ball, cylinder (axis = X like Roblox), wedge, corner wedge. Unit size, centred, interleaved pos+normal ---- */
  var SHAPES = (function () {
    function mk(d) { var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(d), gl.STATIC_DRAW); return { b: b, n: d.length / 6 }; }
    function tri(d, a, b2, c2, n) { [a, b2, c2].forEach(function (p) { d.push(p[0], p[1], p[2], n[0], n[1], n[2]); }); }
    var sph = [], cyl = [], wed = [], cor = [], i, j, S = 16, R = 12;
    function sp(u, v) { var th = u / S * 2 * Math.PI, ph = v / R * Math.PI; return [Math.sin(ph) * Math.cos(th) * .5, Math.cos(ph) * .5, Math.sin(ph) * Math.sin(th) * .5]; }
    for (i = 0; i < S; i++) for (j = 0; j < R; j++) { var a = sp(i, j), b2 = sp(i + 1, j), c2 = sp(i + 1, j + 1), d2 = sp(i, j + 1);
      [[a, c2, b2], [a, d2, c2]].forEach(function (t) { t.forEach(function (p) { sph.push(p[0], p[1], p[2], p[0] * 2, p[1] * 2, p[2] * 2); }); }); }
    for (i = 0; i < 24; i++) { var t0 = i / 24 * 2 * Math.PI, t1 = (i + 1) / 24 * 2 * Math.PI, y0 = Math.cos(t0) * .5, z0 = Math.sin(t0) * .5, y1 = Math.cos(t1) * .5, z1 = Math.sin(t1) * .5;
      var n0 = [0, y0 * 2, z0 * 2], n1 = [0, y1 * 2, z1 * 2];
      [[-.5, y0, z0, n0], [.5, y0, z0, n0], [.5, y1, z1, n1], [-.5, y0, z0, n0], [.5, y1, z1, n1], [-.5, y1, z1, n1]].forEach(function (p) { cyl.push(p[0], p[1], p[2], p[3][0], p[3][1], p[3][2]); });
      tri(cyl, [.5, 0, 0], [.5, y0, z0], [.5, y1, z1], [1, 0, 0]); tri(cyl, [-.5, 0, 0], [-.5, y1, z1], [-.5, y0, z0], [-1, 0, 0]); }
    var s2 = Math.SQRT1_2;   // wedge: tall side at +Z, slope faces -Z and up
    tri(wed, [-.5, -.5, -.5], [.5, -.5, -.5], [.5, -.5, .5], [0, -1, 0]); tri(wed, [-.5, -.5, -.5], [.5, -.5, .5], [-.5, -.5, .5], [0, -1, 0]);
    tri(wed, [-.5, -.5, .5], [.5, -.5, .5], [.5, .5, .5], [0, 0, 1]); tri(wed, [-.5, -.5, .5], [.5, .5, .5], [-.5, .5, .5], [0, 0, 1]);
    tri(wed, [-.5, -.5, -.5], [.5, .5, .5], [.5, -.5, -.5], [0, s2, -s2]); tri(wed, [-.5, -.5, -.5], [-.5, .5, .5], [.5, .5, .5], [0, s2, -s2]);
    tri(wed, [.5, -.5, -.5], [.5, .5, .5], [.5, -.5, .5], [1, 0, 0]); tri(wed, [-.5, -.5, -.5], [-.5, -.5, .5], [-.5, .5, .5], [-1, 0, 0]);
    // corner wedge: a pyramid-like corner (base square, apex above the +X+Z corner)
    var A = [-.5, -.5, -.5], B = [.5, -.5, -.5], C = [.5, -.5, .5], D = [-.5, -.5, .5], T = [.5, .5, .5];
    tri(cor, A, B, C, [0, -1, 0]); tri(cor, A, C, D, [0, -1, 0]); tri(cor, B, T, C, [1, 0, 0]); tri(cor, D, C, T, [0, 0, 1]); tri(cor, A, T, B, [0, s2, -s2]); tri(cor, A, D, T, [-s2, s2, 0]);
    return { 1: mk(sph), 2: mk(cyl), 3: mk(wed), 4: mk(cor) };
  })();
  /* model matrix from a part: position, Roblox rotation matrix (row-major 3x3 or null) and size; the 3x3 normal matrix goes in nm */
  function partM(b, sx, sy, sz, nm) {
    var M = ident(), r = b.rot;
    if (r) { M[0] = r[0] * sx; M[1] = r[3] * sx; M[2] = r[6] * sx; M[4] = r[1] * sy; M[5] = r[4] * sy; M[6] = r[7] * sy; M[8] = r[2] * sz; M[9] = r[5] * sz; M[10] = r[8] * sz; nm.set([r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]]); }
    else { M[0] = sx; M[5] = sy; M[10] = sz; nm.set(I3); }
    M[12] = b.x; M[13] = b.y; M[14] = b.z; return M;
  }
  var NMB = new Float32Array(9);
  function drawPart(b, C, alpha) {    // rotated / shaped / see-through parts (plain boxes with no rotation take the fast path)
    var sh = b.shape ? SHAPES[b.shape] : null, M = partM(b, b.sx, b.sy, b.sz, NMB), tex = !sh ? b.tex : null;
    if (tex && tex.t) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex.t); gl.uniform1i(UL.uTex, 0); gl.uniform3f(UL.uSize, b.sx, b.sy, b.sz); gl.uniform1f(UL.uTexMode, tex.mode); gl.uniform1f(UL.uFace, tex.face); } else gl.uniform1f(UL.uTexMode, 0);
    gl.uniformMatrix3fv(UL.uNM, false, NMB); gl.uniform1f(UL.uAlpha, alpha); gl.uniformMatrix4fv(UL.uM, false, M); gl.uniform3f(UL.uCol, b.c[0], b.c[1], b.c[2]); gl.uniform1f(UL.uKind, sh ? 0 : 1);
    if (sh) { gl.bindBuffer(gl.ARRAY_BUFFER, sh.b); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12); gl.drawArrays(gl.TRIANGLES, 0, sh.n); gl.bindBuffer(gl.ARRAY_BUFFER, cubeBuf); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12); }
    else gl.drawArrays(gl.TRIANGLES, 0, 36);
  }


  /* ---------- 3D models (MeshPart shapes) ----------
   * The server converts every MeshPart's mesh to an .obj (or the owner attaches one). Each model is stretched to its part's size, like Roblox does,
   * and drawn instead of the plain block. Collision still uses the block. Rotation is applied (v67); collision still uses the part's axis-aligned bounds. */
  var MVS = 'attribute vec3 aPos,aNrm;attribute vec2 aUV;uniform mat4 uPV,uM;varying vec3 vN,vW;varying vec2 vUV;void main(){vec4 w=uM*vec4(aPos,1.);vW=w.xyz;vN=normalize(mat3(uM)*aNrm);vUV=aUV;gl_Position=uPV*w;}';
  var MFS = 'precision mediump float;varying vec3 vN,vW;varying vec2 vUV;uniform vec3 uCol,uCam,uFogC;uniform float uHasTex,uFlip,uBr,uFogE;uniform sampler2D uTex;' +
    'void main(){vec3 L=normalize(vec3(.45,.85,.3));vec3 n=normalize(vN);if(!gl_FrontFacing)n=-n;float d=max(dot(n,L),0.);vec3 c=uCol;float a=1.;' +
    'if(uHasTex>.5){vec2 uv=vec2(vUV.x,mix(vUV.y,1.-vUV.y,uFlip));vec4 t=texture2D(uTex,uv);if(t.a<.08)discard;c=t.rgb;}' +
    'c*=.52+.55*d;float fog=smoothstep(uFogE*.29,uFogE,length(vW-uCam));c=mix(c*uBr,uFogC,fog);gl_FragColor=vec4(c,1.);}';
  var mprog = (function () {
    try {
      var p = gl.createProgram(); gl.attachShader(p, shader(gl.VERTEX_SHADER, MVS)); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, MFS));
      gl.bindAttribLocation(p, 0, 'aPos'); gl.bindAttribLocation(p, 1, 'aNrm'); gl.bindAttribLocation(p, 2, 'aUV'); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return null; return p;
    } catch (e) { return null; }
  })();
  var ML = {}; if (mprog) ['uBr', 'uFogE', 'uFogC', 'uPV', 'uM', 'uCol', 'uCam', 'uHasTex', 'uFlip', 'uTex'].forEach(function (n) { ML[n] = gl.getUniformLocation(mprog, n); });
  var MESHES = {}, MESHVERTS = 0, MESH_VERT_CAP = 1500000;
  function parseObj(txt) {          // -> { data: Float32Array(pos3 nrm3 uv2 per vertex), n, min, max } or null
    var V = [], VT = [], VN = [], out = [], lines = txt.split('\n'), min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9], i, k;
    function idx(s, len) { var n = parseInt(s, 10); return isNaN(n) ? -1 : (n < 0 ? len + n : n - 1); }
    for (i = 0; i < lines.length; i++) {
      var ln = lines[i]; if (ln.charCodeAt(0) !== 118 && ln.charCodeAt(0) !== 102) continue;     // only v / vt / vn / f lines matter
      var t = ln.trim().split(/\s+/), h = t[0];
      if (h === 'v') { var vx = +t[1], vy = +t[2], vz = +t[3]; if (!isFinite(vx + vy + vz)) continue; V.push([vx, vy, vz]); for (k = 0; k < 3; k++) { if (V[V.length - 1][k] < min[k]) min[k] = V[V.length - 1][k]; if (V[V.length - 1][k] > max[k]) max[k] = V[V.length - 1][k]; } }
      else if (h === 'vt') VT.push([+t[1] || 0, +t[2] || 0]);
      else if (h === 'vn') VN.push([+t[1] || 0, +t[2] || 0, +t[3] || 0]);
      else if (h === 'f' && t.length >= 4) {
        var vs = []; for (k = 1; k < t.length; k++) { var q = t[k].split('/'); vs.push([idx(q[0], V.length), q[1] ? idx(q[1], VT.length) : -1, q[2] ? idx(q[2], VN.length) : -1]); }
        for (k = 1; k + 1 < vs.length; k++) {                                                   // fan-triangulate polygons
          var tri = [vs[0], vs[k], vs[k + 1]], ok = true; tri.forEach(function (q2) { if (!V[q2[0]]) ok = false; }); if (!ok) continue;
          var a = V[tri[0][0]], b = V[tri[1][0]], c2 = V[tri[2][0]], ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c2[0] - a[0], wy = c2[1] - a[1], wz = c2[2] - a[2];
          var fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx, fl = Math.hypot(fx, fy, fz) || 1; fx /= fl; fy /= fl; fz /= fl;
          for (var j = 0; j < 3; j++) { var q3 = tri[j], p = V[q3[0]], nn = q3[2] >= 0 && VN[q3[2]] ? VN[q3[2]] : [fx, fy, fz], uv = q3[1] >= 0 && VT[q3[1]] ? VT[q3[1]] : [0, 0]; out.push(p[0], p[1], p[2], nn[0], nn[1], nn[2], uv[0], uv[1]); }
          if (out.length > 8 * 600000) break;
        }
      }
    }
    if (!out.length) return null; return { data: new Float32Array(out), n: out.length / 8, min: min, max: max };
  }
  function addMesh(id, txt) {
    var m = parseObj(txt); if (!m || MESHVERTS + m.n > MESH_VERT_CAP) return null; MESHVERTS += m.n;
    var b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, m.data, gl.STATIC_DRAW); m.data = null; m.buf = b; MESHES[id] = m; return m;
  }
  function loadModels(j) {
    if (!mprog || !j || !j.models || !j.meshIds || !j.meshIds.length) return;
    var have = {}, map = j.texMap || {}; j.meshIds.forEach(function (i) { have[i] = 1; });
    var uses = {}; j.models.forEach(function (t) { var id = assetKey(t.u); if (id && have[id]) (uses[id] = uses[id] || []).push(t.b); });
    Object.keys(uses).forEach(function (id) {
      fetch('/api/places/' + encodeURIComponent(PLACE) + '/mesh/' + id, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : Promise.reject(); }).then(function (txt) {
        var m = MESHES[id] || addMesh(id, txt); if (!m) return;
        uses[id].forEach(function (bi) { var b = BOXES[bi]; if (!b) return; b.mesh = m; if (!b.tex && map['m' + id]) { var e = getTex(map['m' + id]); b.mtex = e; } });
        TEXSTAT.models = (TEXSTAT.models || 0) + 1;
      }).catch(function () { /* this model could not be loaded: the plain block stays */ });
    });
  }
  function bindCube() { gl.useProgram(prog); gl.bindBuffer(gl.ARRAY_BUFFER, cubeBuf); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12); gl.disableVertexAttribArray(2); }
  function drawMeshes(PV, C) {
    if (!mprog) return; var any = false, i;
    for (i = 0; i < BOXES.length; i++) if (BOXES[i].mesh && !BOXES[i].hidden) { any = true; break; } if (!any) return;
    gl.useProgram(mprog); gl.uniform1f(ML.uBr, LIGHT.br); gl.uniform1f(ML.uFogE, LIGHT.fogE); gl.uniform3f(ML.uFogC, LIGHT.fog[0], LIGHT.fog[1], LIGHT.fog[2]); gl.uniformMatrix4fv(ML.uPV, false, PV); gl.uniform3f(ML.uCam, C[0], C[1], C[2]); gl.uniform1f(ML.uFlip, SETS.vflip ? 1 : 0); gl.uniform1i(ML.uTex, 0);
    gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1); gl.enableVertexAttribArray(2);
    for (i = 0; i < BOXES.length; i++) {
      var b = BOXES[i], m = b.mesh; if (!m || b.hidden) continue;
      var sx = (b.sx || b.w) / Math.max(.001, m.max[0] - m.min[0]), sy = (b.sy || b.h) / Math.max(.001, m.max[1] - m.min[1]), sz = (b.sz || b.d) / Math.max(.001, m.max[2] - m.min[2]);
      var cx = (m.min[0] + m.max[0]) / 2, cy = (m.min[1] + m.max[1]) / 2, cz = (m.min[2] + m.max[2]) / 2, M = ident();      // T(box) * S * T(-centre)
      var rr = b.rot;
      if (rr) { M[0] = rr[0] * sx; M[1] = rr[3] * sx; M[2] = rr[6] * sx; M[4] = rr[1] * sy; M[5] = rr[4] * sy; M[6] = rr[7] * sy; M[8] = rr[2] * sz; M[9] = rr[5] * sz; M[10] = rr[8] * sz;
        var lx = cx * sx, ly = cy * sy, lz = cz * sz; M[12] = b.x - (M[0] / sx * lx + M[4] / sy * ly + M[8] / sz * lz); M[13] = b.y - (M[1] / sx * lx + M[5] / sy * ly + M[9] / sz * lz); M[14] = b.z - (M[2] / sx * lx + M[6] / sy * ly + M[10] / sz * lz); }
      else { M[0] = sx; M[5] = sy; M[10] = sz; M[12] = b.x - cx * sx; M[13] = b.y - cy * sy; M[14] = b.z - cz * sz; }
      var te = (b.tex && b.tex.t && b.tex) || (b.mtex && b.mtex.t ? { t: b.mtex.t } : null);
      if (te) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, te.t); }
      gl.uniform1f(ML.uHasTex, te ? 1 : 0); gl.uniform3f(ML.uCol, b.c[0], b.c[1], b.c[2]); gl.uniformMatrix4fv(ML.uM, false, M);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.buf); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24);
      gl.drawArrays(gl.TRIANGLES, 0, m.n);
    }
    bindCube();
  }

  /* ---------- the map: same for every client, generated from the place id ---------- */
  function rng(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; };
  var PAL = [[.84, .2, .2], [.1, .45, .9], [.15, .7, .3], [.95, .78, .1], [.62, .3, .85], [.95, .5, .1], [.1, .75, .78], [.9, .45, .65]];
  var BOXES = [];   // solid blocks { x,y,z (centre), w,h,d, c }
  function buildMap() {
    var seed = 0; for (var i = 0; i < PLACE.length; i++) seed = (seed * 31 + PLACE.charCodeAt(i)) | 0;
    var R = rng(seed + 7), i2;
    BOXES.push({ x: 0, y: .5, z: 0, w: 24, h: 1, d: 24, c: [.36, .38, .42] });                        // spawn platform
    for (i2 = 0; i2 < 8; i2++) BOXES.push({ x: 18 + i2 * 3.2, y: .75 + i2 * 1.5, z: -26, w: 3.2, h: 1.5 + i2 * 1.5, d: 10, c: PAL[i2 % PAL.length] });   // staircase
    BOXES.push({ x: 18 + 8 * 3.2 + 4, y: 12.5, z: -26, w: 12, h: 1, d: 12, c: [.95, .78, .1] });       // top landing
    for (i2 = 0; i2 < 16; i2++) {
      var a = R() * Math.PI * 2, r = 30 + R() * 90, w = 4 + R() * 12, h = 2 + R() * 14, d = 4 + R() * 12;
      BOXES.push({ x: Math.cos(a) * r, y: h / 2, z: Math.sin(a) * r, w: w, h: h, d: d, c: PAL[(R() * PAL.length) | 0] });
    }
    for (i2 = 0; i2 < 5; i2++) BOXES.push({ x: -34 + i2 * 9, y: 5, z: 30, w: 3, h: 10, d: 3, c: [.8, .8, .82] });   // pillars
  }
  buildMap();
  /* uploaded place (.rbxlx): swap the default map for the real blocks before joining */
  function loadMap() {
    if (PLACE === '0') return Promise.resolve();
    return fetch('/api/places/' + encodeURIComponent(PLACE) + '/map', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.boxes && j.boxes.length) { BOXES.length = 0; j.boxes.forEach(function (b, bi) {
        var o = { x: b[0], y: b[1], z: b[2], w: b[3], h: b[4], d: b[5], c: [b[6], b[7], b[8]], sx: b[3], sy: b[4], sz: b[5] }, e = j.ext && j.ext[bi];
        if (e) { if (e[0]) o.rot = e[0]; if (e[1]) o.shape = e[1]; if (e[2] > 0.02) o.alpha = Math.max(.08, 1 - e[2]); if (e[3] === 0) o.noCollide = true; if (e[4]) { o.sx = e[4]; o.sy = e[5]; o.sz = e[6]; } }
        BOXES.push(o);
      }); }
      loadTextures(j); loadModels(j); loadScripts(j);
    }).catch(function () {});
  }
  /* ---------- textures from the uploaded game ----------
   * Decal / Texture / MeshPart links look like rbxassetid://123. Roblox's own servers are not reachable from here, so the uploader attaches
   * the pictures to the game (Games page > Textures); j.texMap maps asset id -> image url on this site. Links that are already data: or
   * same-site urls load directly. Unmatched links are listed in the game console (Esc menu). */
  var TEXSTAT = { want: 0, loaded: 0, missing: [] }, TEXCACHE = {};
  function assetKey(u) { var m = String(u || '').match(/(\d{3,})/); return m ? m[1] : ''; }
  function makeTex(img) {   // WebGL1 needs power-of-two sizes for REPEAT + mipmaps, so draw it into a 256x256 canvas first
    var c = document.createElement('canvas'); c.width = c.height = 256; c.getContext('2d').drawImage(img, 0, 0, 256, 256);
    var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c); gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT); return t;
  }
  function getTex(url) {
    if (TEXCACHE[url]) return TEXCACHE[url];
    var e = TEXCACHE[url] = { t: null }, im = new Image(); im.onload = function () { try { e.t = makeTex(im); TEXSTAT.loaded++; } catch (x) { /* bad image */ } }; im.src = url; return e;
  }
  function loadTextures(j) {
    var list = (j && j.textures) || [], map = (j && j.texMap) || {}, seen = {};
    TEXSTAT.want = list.length;
    list.forEach(function (tx) {
      var b = BOXES[tx.b]; if (!b || b.tex) return;
      var url = /^(data:image\/|\/uploads\/)/.test(tx.u) ? tx.u : map[assetKey(tx.u)];
      if (!url) { var k = assetKey(tx.u) || tx.u; if (!seen[k]) { seen[k] = 1; TEXSTAT.missing.push(k); } return; }
      var e = getTex(url); b.tex = { get t() { return e.t; }, mode: tx.f === 'decal' ? 1 : 2, face: tx.f === 'mesh' || tx.f === 'texture' ? -1 : (tx.fc === undefined ? -1 : tx.fc) };
    });
    if (j && j.sky) {   /* Sky: use the front picture (or any side) as the backdrop behind the world */
      var su = [j.sky[2], j.sky[0], j.sky[3], j.sky[4], j.sky[5]].filter(Boolean).map(function (u) { return /^(data:image\/|\/uploads\/)/.test(u) ? u : map[assetKey(u)]; }).filter(Boolean)[0], se = $('sky');
      if (su && se) { se.style.backgroundImage = 'url(' + su + ')'; se.style.backgroundSize = 'cover'; se.style.backgroundPosition = 'center'; }
    }
  }
  /* ---------- scripts from the uploaded game ----------
   * Script / LocalScript / ModuleScript sources run in our own Lua interpreter (lua.js) with a Roblox API on top (robloxapi.js: workspace, Instance.new,
   * Vector3, Color3, Players, events, Touched, TweenService...). Every player's client runs the scripts itself, so changes are not shared between players
   * and there is no server-side authority. Unsupported APIs raise a normal script error that is printed to the chat log. */
  var scriptTp = null, lastTp = 0, OBJS = [], TEXTS = [], SCRIPTS = [], MAPNAMES = [], RT = null, RTSTARTED = false, GAMEID = 0;
  function loadScripts(j) {
    SCRIPTS = ((j && j.scripts) || []).filter(function (x) { return x && typeof x.s === 'string'; });
    OBJS = (j && j.objs) || []; TEXTS = ((j && j.texts) || []).filter(function (t) { return t && typeof t.t === 'string'; }); buildTexts();
    MAPNAMES = (j && j.names) || []; GAMEID = (j && j.placeId) || 0; window.NYXO_SCRIPTS = SCRIPTS;
    if (SCRIPTS.length) fillScriptPanel();
  }
  function startScripts() {
    if (RTSTARTED || !SCRIPTS.length || !window.NyxoLua || !window.NyxoRoblox) return; RTSTARTED = true;
    var L = NyxoLua.create({ print: function (t) { logLine('', t, true); }, warn: function (t) { logLine('', t, true); }, now: function () { return performance.now() / 1000; } });
    RT = NyxoRoblox.install(L, {
      boxes: BOXES, objs: OBJS, names: MAPNAMES, placeId: GAMEID, touch: ISTOUCH,
      setSpeed: function (v) { if (v >= 0 && v <= 500) SPEED = v; }, setJump: function (v) { if (v >= 0 && v <= 500) JUMP = v; }, jump: function () { if (me && me.ground) { me.vy = JUMP; me.ground = false; } },
      setHealth: function (h, mx) { var el = $('hp'); if (el) el.style.width = Math.max(0, Math.min(100, h / (mx || 100) * 100)) + '%'; },
      setFov: function (v) { if (v >= 20 && v <= 120) CAMFOV = v; }, viewport: function () { return [innerWidth, innerHeight]; },
      camera: function () { if (!LASTCAM) return null; var c = LASTCAM.C, t = LASTCAM.T, l = Math.hypot(t[0] - c[0], t[1] - c[1], t[2] - c[2]) || 1; return { x: c[0], y: c[1], z: c[2], lx: (t[0] - c[0]) / l, ly: (t[1] - c[1]) / l, lz: (t[2] - c[2]) / l }; },
      project: function (x, y, z) { if (!LASTCAM) return null; var PV = LASTCAM.PV, cx = PV[0] * x + PV[4] * y + PV[8] * z + PV[12], cy = PV[1] * x + PV[5] * y + PV[9] * z + PV[13], cw = PV[3] * x + PV[7] * y + PV[11] * z + PV[15]; return [(cx / cw * .5 + .5) * innerWidth, (1 - (cy / cw * .5 + .5)) * innerHeight, cw]; },
      setLighting: applyLighting,
      setCoreGui: function (n, on) { var map = { PlayerList: 'lb', Chat: 'chatwrap', Health: 'health' }, ids = n === 'All' ? ['lb', 'chatwrap', 'health'] : map[n] ? [map[n]] : []; ids.forEach(function (i) { var e = $(i); if (e) e.style.display = on ? '' : 'none'; }); }, me: function () { return me; }, players: function () { return players; },
      teleport: function (x, y, z) { if (me) { me.x = x; me.y = y; me.z = z; me.vy = 0; scriptTp = { x: x, y: y, z: z }; } }, die: function () { respawn(); },
      log: function (t) { logLine('', t, true); }, warn: function (t) { logLine('', t, true); }
    });
    try { RT.start(SCRIPTS); } catch (e) { logLine('', 'Scripts failed to start: ' + (e && e.message), true); }
    fillScriptPanel();
  }
  function fillScriptPanel() {
    var box = $('scripts'); if (!box) return; box.textContent = '';
    var h = document.createElement('div'); h.className = 'sh'; h.textContent = 'Game scripts (' + SCRIPTS.length + (RTSTARTED ? ', running' : ', loaded') + ')'; box.appendChild(h);
    SCRIPTS.slice(0, 60).forEach(function (sc) {
      var d = document.createElement('details'), sm = document.createElement('summary'), pre = document.createElement('pre');
      sm.textContent = sc.c + ': ' + (sc.p ? sc.p + '.' : '') + sc.n; pre.textContent = sc.s.slice(0, 4000) + (sc.s.length > 4000 ? '\n-- (cut)' : '');
      d.appendChild(sm); d.appendChild(pre); box.appendChild(d);
    });
    var t = document.createElement('div'); t.className = 'sh'; t.textContent = 'Textures: ' + TEXSTAT.loaded + ' loaded of ' + TEXSTAT.want + ' links' + (TEXSTAT.models ? '; 3D models: ' + TEXSTAT.models : '') + (TEXSTAT.missing.length ? '; no image attached for ids ' + TEXSTAT.missing.slice(0, 12).join(', ') : ''); box.appendChild(t);
    box.style.display = '';
  }
  function groundAt(x, z, feet) {           // highest surface under (x,z) that is not above the feet
    var g = 0;
    BOXES.forEach(function (b) { if (b.noCollide) return; var top = b.y + b.h / 2; if (Math.abs(x - b.x) < b.w / 2 + .6 && Math.abs(z - b.z) < b.d / 2 + .6 && top <= feet + STEP && top > g) g = top; });
    return g;
  }

  /* ---------- players ---------- */
  var players = {}, me = null, myId = null, ws = null, tagsEl = $('tags'), RAD = 1, HEIGHT = 5;
  var NAMECOL = ['#fd2929', '#01a2ff', '#02b857', '#a34bd9', '#ff6c1c', '#ffc90a', '#fa7aaa', '#caf06a'];
  var nameColor = function (n) { var h = 0; for (var i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) | 0; return NAMECOL[Math.abs(h) % NAMECOL.length]; };
  function addPlayer(d, local) {
    if (players[d.id]) return players[d.id];
    var p = { id: d.id, name: d.name, x: d.x, y: d.y, z: d.z, tx: d.x, ty: d.y, tz: d.z, ry: d.ry || 0, try: d.ry || 0, a: d.a || 'idle', phase: 0, amp: 0, local: !!local, ready: false, vy: 0, ground: false, bub: null, bubUntil: 0 };
    p.r = AR.create(canvas, { world: true });
    var o = d.outfit || {}; p.r.set(AR.outfit(o.colors || {}, (o.worn || []).filter(function (w) { return w.type !== 'Gear'; }))).then(function () { p.ready = true; if (local) hideLoading(); });
    p.tag = document.createElement('div'); p.tag.className = 'tag'; p.tag.innerHTML = '<span class="bub" style="display:none"></span><span class="nm"></span>';
    p.verified = !!d.verified; p.tag.lastChild.textContent = p.name; p.tag.lastChild.style.color = nameColor(p.name);
    if (p.verified) { var vb = document.createElement('img'); vb.src = '/img/verified.svg'; vb.alt = 'Verified'; vb.title = 'Verified'; vb.className = 'vbadge'; p.tag.lastChild.appendChild(vb); }
    tagsEl.appendChild(p.tag);
    p.bubEl = p.tag.firstChild; players[p.id] = p; refreshBoard(); return p;
  }
  function removePlayer(id) { var p = players[id]; if (!p) return; try { p.r.destroy(); } catch (e) { /* ignore */ } p.tag.remove(); delete players[id]; refreshBoard(); }
  function refreshBoard() {
    var list = Object.keys(players).map(function (k) { return players[k]; }).sort(function (a, b) { return a.name.localeCompare(b.name); }), h = $('lbl'); h.textContent = '';
    list.forEach(function (p) { var d = document.createElement('div'); d.className = 'r' + (p.local ? ' me' : ''); d.textContent = p.name; if (p.stats) { var sp = document.createElement('span'); sp.className = 'st'; sp.textContent = Object.keys(p.stats).slice(0, 3).map(function (k) { return k + ': ' + p.stats[k]; }).join('  '); d.appendChild(sp); } if (p.verified) { var vi = document.createElement('img'); vi.src = '/img/verified.svg'; vi.className = 'vbadge'; vi.alt = 'Verified'; d.appendChild(vi); } h.appendChild(d); });
  }

  /* ---------- chat ---------- */
  function logLine(name, msg, sys) {
    var d = document.createElement('div'), log = $('log');
    if (sys) { d.className = 'sys'; d.textContent = msg; }
    else { var n = document.createElement('span'); n.style.color = nameColor(name); n.textContent = '[' + name + ']: '; d.appendChild(n); d.appendChild(document.createTextNode(msg)); }
    log.appendChild(d); while (log.children.length > 40) log.removeChild(log.firstChild);
  }
  var chatIn = $('chatin');
  /* /e <emote> (also /emote): wave, point, cheer, laugh, dance, dance2, dance3, salute, sit. Moving or jumping stops it. */
  function emoteCmd(m) {
    var x = /^\/(?:e|emote)(?:\s+(\S+))?\s*$/i.exec(m); if (!x) return false;
    var list = AR.EMOTES || [], n = (x[1] || '').toLowerCase();
    if (!n || list.indexOf(n) < 0) { logLine('', (n ? 'Unknown emote "' + n.slice(0, 20) + '". ' : '') + 'Try /e ' + list.join(', /e '), true); return true; }
    if (!me) return true;
    me.emote = { n: n, start: performance.now() };
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'e', n: n }));
    return true;
  }
  function openChat() { if (menuOn()) return; chatIn.focus(); }
  chatIn.addEventListener('keydown', function (e) {
    e.stopPropagation();
    if (e.key === 'Enter') { var m = chatIn.value.trim(); if (m && !emoteCmd(m) && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'c', m: m })); chatIn.value = ''; chatIn.blur(); canvas.focus(); }
    else if (e.key === 'Escape') { chatIn.value = ''; chatIn.blur(); canvas.focus(); }
  });
  $('bchat').onclick = openChat;

  /* ---------- menu ---------- */
  function menuOn() { return $('menu').classList.contains('on'); }
  function toggleMenu(v) { $('menu').classList[(v == null ? !menuOn() : v) ? 'add' : 'remove']('on'); if (!menuOn()) canvas.focus(); }
  $('bmenu').onclick = function () { toggleMenu(); }; $('mres').onclick = function () { toggleMenu(false); };
  $('mreset').onclick = function () { respawn(); toggleMenu(false); }; $('munstick').onclick = function () { unstick(me); toggleMenu(false); logLine('', 'Moved to the nearest free spot.', true); }; $('mleave').onclick = leaveGame;
  if (DESK) $('mleave').textContent = 'Back to Launcher';
  $('sq').value = SETS.quality; $('ss').value = SETS.sens; $('sf').checked = SETS.fps; $('fps').style.display = SETS.fps ? 'block' : 'none';
  $('sq').onchange = function () { SETS.quality = $('sq').value; saveSets(); };
  $('ss').oninput = function () { SETS.sens = +$('ss').value; saveSets(); };
  $('svf').checked = SETS.vflip; $('svf').onchange = function () { SETS.vflip = $('svf').checked; saveSets(); };
  $('sf').onchange = function () { SETS.fps = $('sf').checked; $('fps').style.display = SETS.fps ? 'block' : 'none'; saveSets(); };
  function toggleFullscreen() {
    if (DESK) return DESK.toggleFullscreen();
    if (document.fullscreenElement) document.exitFullscreen(); else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen();
  }
  $('mfull').onclick = function () { toggleFullscreen(); canvas.focus(); };

  /* ---------- input + camera ---------- */
  var keys = {}, cam = { yaw: 0, pitch: .38, dist: 13 }, look = null;
  addEventListener('keydown', function (e) {
    if (document.activeElement === chatIn) return;
    if (e.key === 'Escape') { toggleMenu(); return; }
    if (DESK && e.key === 'F11') { e.preventDefault(); return; }               // handled by the app window
    if (e.key === '/') { e.preventDefault(); openChat(); return; }
    if (menuOn()) return;
    if (RT) RT.input('down', e.code);
    keys[e.code] = true; if (e.code === 'Space' || e.code.indexOf('Arrow') === 0) e.preventDefault();
  });
  addEventListener('keyup', function (e) { keys[e.code] = false; if (RT && document.activeElement !== chatIn) RT.input('up', e.code); });
  canvas.addEventListener('mousedown', function (e) { if (RT && !menuOn()) RT.input('down', 'Mouse' + e.button); });
  addEventListener('mouseup', function (e) { if (RT) RT.input('up', 'Mouse' + e.button); });
  addEventListener('mousemove', function (e) { if (RT) RT.mouse(e.clientX, e.clientY); });
  addEventListener('blur', function () { keys = {}; });
  canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  canvas.addEventListener('pointerdown', function (e) { canvas.focus(); if (e.button === 2 || e.pointerType === 'touch') { look = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); } });
  canvas.addEventListener('pointermove', function (e) {
    if (!look) return; cam.yaw -= (e.clientX - look.x) * .006 * SETS.sens; cam.pitch = Math.max(-.2, Math.min(1.35, cam.pitch + (e.clientY - look.y) * .005 * SETS.sens)); look.x = e.clientX; look.y = e.clientY;
  });
  canvas.addEventListener('pointerup', function () { look = null; }); canvas.addEventListener('pointercancel', function () { look = null; });
  canvas.addEventListener('wheel', function (e) { e.preventDefault(); cam.dist = Math.max(3, Math.min(45, cam.dist * (1 + e.deltaY * .001))); }, { passive: false });

  /* ---------- touch controls: left thumb-stick, Jump button, drag to look, pinch to zoom ---------- */
  var JOY = { x: 0, y: 0 }, JUMPT = false, ISTOUCH = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
  if (ISTOUCH) document.body.classList.add('touch');
  (function () {
    var joy = $('joy'), knob = $('knob'), jb = $('jump'), pid = null;
    function setKnob(e) {
      var r = joy.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, R = r.width / 2 - 8;
      var dx = e.clientX - cx, dy = e.clientY - cy, l = Math.hypot(dx, dy) || 1, k = Math.min(1, l / R);
      var ux = dx / l * k, uy = dy / l * k;
      knob.style.left = (r.width / 2 - 30 + ux * R) + 'px'; knob.style.top = (r.height / 2 - 30 + uy * R) + 'px';
      JOY.x = Math.abs(ux) < .12 ? 0 : ux; JOY.y = Math.abs(uy) < .12 ? 0 : -uy;      // up on screen = forward
    }
    function endJoy() { pid = null; JOY.x = JOY.y = 0; knob.style.left = knob.style.top = '35px'; }
    joy.addEventListener('pointerdown', function (e) { e.preventDefault(); pid = e.pointerId; joy.setPointerCapture(e.pointerId); setKnob(e); });
    joy.addEventListener('pointermove', function (e) { if (e.pointerId === pid) setKnob(e); });
    joy.addEventListener('pointerup', function (e) { if (e.pointerId === pid) endJoy(); });
    joy.addEventListener('pointercancel', endJoy);
    jb.addEventListener('pointerdown', function (e) { e.preventDefault(); JUMPT = true; jb.classList.add('on'); jb.setPointerCapture(e.pointerId); });
    var upJ = function () { JUMPT = false; jb.classList.remove('on'); };
    jb.addEventListener('pointerup', upJ); jb.addEventListener('pointercancel', upJ);
    // two fingers on the world = pinch zoom
    var tp = {}, pinch0 = 0, dist0 = 0;
    function cnt() { return Object.keys(tp).length; }
    function pd() { var k = Object.keys(tp); return Math.hypot(tp[k[0]].x - tp[k[1]].x, tp[k[0]].y - tp[k[1]].y); }
    canvas.addEventListener('pointerdown', function (e) { if (e.pointerType !== 'touch') return; tp[e.pointerId] = { x: e.clientX, y: e.clientY }; if (cnt() === 2) { pinch0 = pd(); dist0 = cam.dist; look = null; } });
    canvas.addEventListener('pointermove', function (e) {
      if (!tp[e.pointerId]) return; tp[e.pointerId] = { x: e.clientX, y: e.clientY };
      if (cnt() === 2 && pinch0 > 10) cam.dist = Math.max(3, Math.min(45, dist0 * pinch0 / Math.max(10, pd())));
    });
    var drop = function (e) { delete tp[e.pointerId]; if (cnt() < 2) pinch0 = 0; };
    canvas.addEventListener('pointerup', drop); canvas.addEventListener('pointercancel', drop);
  })();
  addEventListener('keydown', function (e) { if (e.key === 'Tab' && document.activeElement !== chatIn) { e.preventDefault(); $('lb').classList.toggle('off'); } });   // Tab hides / shows the player list (classic Roblox)

  /* ---------- physics ---------- */
  var SPEED = 16, GRAV = 196.2, JUMP = 50, STEP = 1.6, TERMINAL = 250, spawn = { x: 0, y: 3, z: 0 };
  function overlaps(x, y, z) {
    for (var i = 0; i < BOXES.length; i++) { var b = BOXES[i]; if (b.noCollide) continue;
      if (Math.abs(x - b.x) < b.w / 2 + RAD && Math.abs(z - b.z) < b.d / 2 + RAD && y < b.y + b.h / 2 && y + HEIGHT > b.y - b.h / 2) return b; }
    return null;
  }
  /* ---------- getting stuck ----------
   * Three safety nets: (1) if a block ends up around the player (spawned inside a part, a script moved a part onto them) they are pushed out,
   * (2) small ledges are stepped over automatically and a player who keeps pushing without moving gets an automatic hop, (3) Esc > Unstick
   * (or after ~3 s of being wedged) moves the player to the nearest free spot. */
  function freeSpot(x, y, z) { var n = 0; while (overlaps(x, y, z) && n++ < 500) y += 1; return y; }
  function pushOut(p) {
    var b = overlaps(p.x, p.y, p.z); if (!b) return false;
    var top = b.y + b.h / 2 + .05;
    if (top - p.y <= HEIGHT + STEP && !overlaps(p.x, top, p.z)) { p.y = top; p.vy = 0; return true; }       // pop up onto it
    var ex = [[b.x + b.w / 2 + RAD + .05, p.z], [b.x - b.w / 2 - RAD - .05, p.z], [p.x, b.z + b.d / 2 + RAD + .05], [p.x, b.z - b.d / 2 - RAD - .05]], best = null, bd = 1e9;
    ex.forEach(function (e) { var d = Math.hypot(e[0] - p.x, e[1] - p.z); if (d < bd && !overlaps(e[0], p.y, e[1])) { bd = d; best = e; } });
    if (best) { p.x = best[0]; p.z = best[1]; return true; }
    p.y = freeSpot(p.x, p.y, p.z); p.vy = 0; return true;                                                  // boxed in on every side: go up
  }
  function unstick(p) {
    if (!p) return;
    if (!pushOut(p)) {                                                                                    // not inside anything: find the closest open ground within a few studs
      var best = null, bd = 1e9;
      for (var r = 3; r <= 24 && !best; r += 3) for (var a = 0; a < 12; a++) {
        var x = p.x + Math.cos(a * Math.PI / 6) * r, z = p.z + Math.sin(a * Math.PI / 6) * r, y = freeSpot(x, groundAt(x, z, p.y + HEIGHT * 2), z);
        var d = Math.hypot(x - p.x, z - p.z) + Math.abs(y - p.y) * 2; if (!overlaps(x, y, z) && d < bd) { bd = d; best = [x, y, z]; }
      }
      if (best) { p.x = best[0]; p.y = best[1]; p.z = best[2]; } else { p.x = spawn.x; p.y = freeSpot(spawn.x, spawn.y, spawn.z); p.z = spawn.z; }
      p.vy = 0;
    }
    p.stuckT = 0; netReset();
  }
  function netReset() { lastKey = ''; if (me && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'rs', x: me.x, y: me.y, z: me.z })); }
  function stepLocal(dt, blocked) {          // blocked = typing in chat / menu open: no input, but gravity still applies
    var p = me; if (!p) return; var K = blocked ? {} : keys;
    if (overlaps(p.x, p.y, p.z)) pushOut(p);
    var f = (K.KeyW || K.ArrowUp ? 1 : 0) - (K.KeyS || K.ArrowDown ? 1 : 0), s = (K.KeyD || K.ArrowRight ? 1 : 0) - (K.KeyA || K.ArrowLeft ? 1 : 0);
    if (!blocked) { f = Math.max(-1, Math.min(1, f + JOY.y)); s = Math.max(-1, Math.min(1, s + JOY.x)); }
    var fx = -Math.sin(cam.yaw), fz = -Math.cos(cam.yaw), rx = Math.cos(cam.yaw), rz = -Math.sin(cam.yaw);
    var dx = fx * f + rx * s, dz = fz * f + rz * s, len = Math.hypot(dx, dz), moving = len > .01;
    if (moving) { dx /= len; dz /= len; p.try = Math.atan2(-dx, -dz); }
    var nx = p.x + (moving ? dx * SPEED * dt : 0), nz = p.z + (moving ? dz * SPEED * dt : 0);
    var ox = p.x, oz = p.z, oy = p.y;
    function stepUp(tx, tz) { for (var r = .4; r <= STEP + .01; r += .4) if (!overlaps(tx, p.y + r, tz)) return r; return 0; }   // smallest rise that clears the ledge
    if (!overlaps(nx, p.y, p.z)) p.x = nx; else if (p.ground) { var r1 = stepUp(nx, p.z); if (r1) { p.x = nx; p.y += r1; } }              // small ledges are walked over
    if (!overlaps(p.x, p.y, nz)) p.z = nz; else if (p.ground) { var r2 = stepUp(p.x, nz); if (r2) { p.z = nz; p.y += r2; } }
    if (moving) {                                                                                           // pushing hard but not getting anywhere?
      var prog = Math.hypot(p.x - ox, p.z - oz) / (SPEED * dt);
      if (prog < .25) { p.stuckT = (p.stuckT || 0) + dt; } else p.stuckT = 0;
      if (p.stuckT > 1.0 && p.ground && !(K.Space || JUMPT)) { p.vy = JUMP; p.ground = false; }               // automatic hop over whatever is in the way
      if (p.stuckT > 4.5) { logLine('', 'You seemed stuck, so Nyxo moved you to a free spot.', true); unstick(p); }
    } else p.stuckT = 0;
    if ((K.Space || (!blocked && JUMPT)) && p.ground) { p.vy = JUMP; p.ground = false; }
    p.vy = Math.max(-TERMINAL, p.vy - GRAV * dt); var ny = p.y + p.vy * dt; p.ground = false;
    if (p.vy <= 0) { var g = groundAt(p.x, p.z, p.y); if (ny <= g) { ny = g; p.vy = 0; p.ground = true; } }
    else { var hit = overlaps(p.x, ny, p.z); if (hit) { ny = p.y; p.vy = 0; } }
    p.y = ny; if (p.y < -60) respawn();
    p.a = !p.ground ? 'jump' : moving ? 'walk' : 'idle';
  }
  function respawn() { if (!me) return; me.x = spawn.x; me.y = freeSpot(spawn.x, spawn.y, spawn.z); me.z = spawn.z; me.vy = 0; me.stuckT = 0; netReset(); }

  /* ---------- network ---------- */
  var lastSent = 0, lastKey = '', welcomed = false, tries = 0, MAX_TRIES = 6, LIMITS_FROM_SERVER = null;
  function connect() {
    var sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?place=' + encodeURIComponent(PLACE));
    sock.onmessage = function (e) {
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'welcome') {
        var again = welcomed; welcomed = true; tries = 0;
        Object.keys(players).forEach(removePlayer); me = null;            // fresh world after a reconnect
        myId = m.id; spawn = m.spawn; document.title = 'Nyxo - ' + m.place.name;
        me = addPlayer(m.me, true); me.x = me.tx = spawn.x; me.y = me.ty = spawn.y; me.z = me.tz = spawn.z; me.ground = false; lastKey = ''; (m.players || []).forEach(function (d) { addPlayer(d, false); });
        var fy = freeSpot(me.x, me.y, me.z); if (fy !== me.y) { me.y = me.ty = fy; netReset(); }          // spawn point inside a block: start on top of it instead of wedged in it
        LIMITS_FROM_SERVER = m.limits || null;
        logLine('', again ? 'Reconnected.' : 'Welcome to ' + m.place.name + '!', true);
        if (again || loaded) $('load').classList.add('off');
        startScripts();
      } else if (m.t === 'join') { var np = addPlayer(m.p, false); logLine('', m.p.name + ' joined the game.', true); if (RT) RT.playerJoined(np); }
      else if (m.t === 'leave') { var p = players[m.id]; if (p) logLine('', p.name + ' left the game.', true); if (RT) RT.playerLeft(m.id); removePlayer(m.id); }
      else if (m.t === 's') m.p.forEach(function (r) { var p = players[r[0]]; if (p && !p.local) { p.tx = r[1]; p.ty = r[2]; p.tz = r[3]; p.try = r[4]; p.a = r[5]; } });
      else if (m.t === 'e') { var ep = players[m.id]; if (ep && !ep.local && (AR.EMOTES || []).indexOf(m.n) >= 0) ep.emote = { n: m.n, start: performance.now() }; }
      else if (m.t === 'c') { var q = players[m.id]; logLine(m.name, m.m); if (RT) RT.chat(m.id, m.m); if (q) { q.bubEl.textContent = m.m; q.bubUntil = performance.now() + 8000; } }
      else if (m.t === 'rb') { if (me) { me.x = m.x; me.y = m.y; me.z = m.z; me.vy = 0; me.tx = m.x; me.ty = m.y; me.tz = m.z; lastKey = ''; } }   // the server rejected a move: snap back to the last accepted position
      else if (m.t === 'sys') logLine('', m.m, true);
      else if (m.t === 'ls') { var sp2 = players[m.id]; if (sp2 && !sp2.local && m.v && typeof m.v === 'object') { sp2.stats = m.v; if (RT) { try { RT.setStats(m.id, m.v); } catch (e) { /* ignore */ } } refreshBoard(); } }
    };
    sock.onclose = function (ev) {
      if (sock !== ws) return;
      var retry = '<a href="/client?place=' + encodeURIComponent(PLACE) + '">Try again</a> &nbsp; ' + BACK;
      if (ev && ev.code === 4001) return fatal('You were removed from the game because unusual movement was detected (speed, flying or teleporting).<br>If you think this is a mistake, tell an Nyxo admin.<br>' + retry);
      if (ev && ev.code === 4000) return fatal('You can only be in one game at a time. You joined another game (or opened this one in another window), so this one was disconnected.<br>' + retry);
      if (!welcomed) return fatal('Could not join this game. The server may be full, the place may not exist, or you are logged out.<br>' + retry);
      if (tries >= MAX_TRIES) return fatal('Disconnected from the game.<br>' + retry);
      tries++; showLoad('Connection lost. Reconnecting (' + tries + '/' + MAX_TRIES + ')...');
      setTimeout(connect, Math.min(5000, 800 * tries));
    };
  }
  function sendState(now) {
    if (!me || !ws || ws.readyState !== 1) return;
    if (scriptTp && now - lastTp > 950) { ws.send(JSON.stringify({ t: 'tp', x: me.x, y: me.y, z: me.z })); scriptTp = null; lastTp = now; lastSent = now; lastKey = ''; return; }   // a game script moved us: tell the server (once a second at most)
    if (scriptTp) return;                                                                      // wait for the teleport to be reported before sending normal updates
    if (now - lastSent < 50) return;
    var k = [me.x.toFixed(2), me.y.toFixed(2), me.z.toFixed(2), me.try.toFixed(2), me.a].join();
    if (k === lastKey && now - lastSent < 600) return; lastKey = k; lastSent = now;
    ws.send(JSON.stringify({ t: 's', x: me.x, y: me.y, z: me.z, ry: me.try, a: me.a }));
  }

  /* ---------- main loop ---------- */
  var last = performance.now(), loaded = false, fpsN = 0, fpsT = performance.now();
  function hideLoading() { if (loaded) return; loaded = true; setTimeout(function () { $('load').classList.add('off'); canvas.focus(); }, 250); }
  function angDiff(a, b) { var d = (b - a + Math.PI) % (Math.PI * 2); if (d < 0) d += Math.PI * 2; return d - Math.PI; }
  function frame(now) {
    requestAnimationFrame(frame);
    var dt = Math.min(.05, (now - last) / 1000); last = now;
    fpsN++; if (now - fpsT >= 500) { if (SETS.fps) $('fps').textContent = Math.round(fpsN * 1000 / (now - fpsT)) + ' FPS'; fpsN = 0; fpsT = now; }
    var dpr = Math.min(2, window.devicePixelRatio || 1) * QSCALE[SETS.quality], W = Math.max(2, Math.round(innerWidth * dpr)), H = Math.max(2, Math.round(innerHeight * dpr));
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    if (me) stepLocal(dt, menuOn() || document.activeElement === chatIn);
    if (RT) { try { RT.frame(dt); } catch (e) { RT = null; logLine('', 'Script runtime stopped: ' + (e && e.message), true); } }
    Object.keys(players).forEach(function (k) {
      var p = players[k];
      if (!p.local) { var k1 = Math.min(1, dt * 14); p.x += (p.tx - p.x) * k1; p.y += (p.ty - p.y) * k1; p.z += (p.tz - p.z) * k1; }
      if (p.emote && p.a !== 'idle' && now - p.emote.start > 400) p.emote = null;                  // walking / jumping ends an emote
      p.ry += angDiff(p.ry, p.try) * Math.min(1, dt * 14);
      var sp = p.a === 'walk' ? 1 : p.a === 'jump' ? .35 : 0; p.amp += (sp - p.amp) * Math.min(1, dt * 12); p.phase += dt * (p.a === 'walk' ? 9.5 : 3);
    });
    sendState(now);
    /* camera follows the local avatar's head */
    var T = me ? [me.x, me.y + 3.2, me.z] : [0, 4, 0];
    var C = [T[0] + Math.sin(cam.yaw) * Math.cos(cam.pitch) * cam.dist, T[1] + Math.sin(cam.pitch) * cam.dist, T[2] + Math.cos(cam.yaw) * Math.cos(cam.pitch) * cam.dist];
    if (C[1] < .6) C[1] = .6;
    var LA = lookAt(C, T), P = persp(CAMFOV * Math.PI / 180, W / H, .5, 2500), PV = mul(P, LA.V); LASTCAM = { C: C, T: T, PV: PV, W: W, H: H };
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(prog); gl.bindBuffer(gl.ARRAY_BUFFER, cubeBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.uniformMatrix4fv(UL.uPV, false, PV); gl.uniform3f(UL.uCam, C[0], C[1], C[2]);
    gl.uniform1f(UL.uBr, LIGHT.br); gl.uniform1f(UL.uFogE, LIGHT.fogE); gl.uniform3f(UL.uFogC, LIGHT.fog[0], LIGHT.fog[1], LIGHT.fog[2]);
    box(PV, C, 0, -2, 0, 4096, 4, 4096, [.47, .5, .48], 1);                                   // baseplate
    var bi2, bb, dx, dz, dd, glass = [];
    for (bi2 = 0; bi2 < BOXES.length; bi2++) {
      bb = BOXES[bi2]; if (bb.hidden || bb.mesh) continue;
      dx = bb.x - C[0]; dz = bb.z - C[2]; dd = Math.sqrt(dx * dx + dz * dz); var big = Math.max(bb.w, bb.h, bb.d);
      if (dd - big > 1000 || (dd > 350 && big < 2.5) || (dd > 600 && big < 8)) continue;          // distance culling (fog hides everything past ~900 studs)
      if (bb.alpha) { glass.push(bb); continue; }
      if (bb.rot || bb.shape) drawPart(bb, C, 1); else box(PV, C, bb.x, bb.y, bb.z, bb.w, bb.h, bb.d, bb.c, 1, bb.tex);
    }
    drawMeshes(PV, C);
    if (glass.length) {                                                                         // glass / see-through parts: far to near, no depth writes
      glass.sort(function (p, q) { return ((q.x - C[0]) * (q.x - C[0]) + (q.y - C[1]) * (q.y - C[1]) + (q.z - C[2]) * (q.z - C[2])) - ((p.x - C[0]) * (p.x - C[0]) + (p.y - C[1]) * (p.y - C[1]) + (p.z - C[2]) * (p.z - C[2])); });
      gl.depthMask(false); glass.forEach(function (t) { drawPart(t, C, t.alpha); }); gl.depthMask(true);
    }                                                                          // MeshParts with a converted / attached model
    Object.keys(players).forEach(function (k) {                                                 // blob shadows
      var p = players[k], g = groundAt(p.x, p.z, p.y + .5), h = Math.max(0, p.y - g), s = Math.max(.5, 1.6 - h * .06);
      gl.uniform3f(UL.uCam, p.x, 0, p.z); box(PV, C, p.x, g + .04, p.z, s * 2, .02, s * 2, [0, 0, 0], 2);
    });
    gl.uniform3f(UL.uCam, C[0], C[1], C[2]);
    Object.keys(players).forEach(function (k) {                                                 // avatars
      var p = players[k]; if (!p.ready) return;
      var model = mul(trans(p.x, p.y, p.z), rotY(p.ry));
      p.r.draw({ t: now / 1000, world: { PV: PV, P: P, rot: mul(LA.rot, rotY(p.ry)), model: model, walk: p.amp > .02 ? { phase: p.phase, amp: p.amp } : null, emote: p.emote ? { n: p.emote.n, t: (now - p.emote.start) / 1000 } : null } });
    });
    if (WTX.length) updateTexts(PV, C);
    /* name tags + chat bubbles follow the heads */
    Object.keys(players).forEach(function (k) {
      var p = players[k], v = [p.x, p.y + 5.7, p.z], cx = PV[0] * v[0] + PV[4] * v[1] + PV[8] * v[2] + PV[12], cy = PV[1] * v[0] + PV[5] * v[1] + PV[9] * v[2] + PV[13], cw = PV[3] * v[0] + PV[7] * v[1] + PV[11] * v[2] + PV[15];
      if (cw <= 0 || Math.hypot(p.x - C[0], p.y - C[1], p.z - C[2]) > 120) { p.tag.style.display = 'none'; return; }
      p.tag.style.display = 'block'; p.tag.style.left = ((cx / cw * .5 + .5) * innerWidth) + 'px'; p.tag.style.top = ((1 - (cy / cw * .5 + .5)) * innerHeight) + 'px';
      p.bubEl.style.display = now < p.bubUntil ? 'block' : 'none';
    });
  }

  /* ---------- text in the game: labels on parts (SurfaceGui / BillboardGui) float over them, ScreenGui text is listed top-centre ---------- */
  var WTX = [], GTXT = null;
  (function () { var st = document.createElement('style'); st.textContent = '.wtx{position:absolute;transform:translate(-50%,-50%);max-width:260px;text-align:center;font:700 15px Arial,sans-serif;color:#fff;text-shadow:0 0 3px #000,0 1px 2px #000;white-space:normal;pointer-events:none;display:none}#gtxt{position:fixed;z-index:4;left:50%;top:10px;transform:translateX(-50%);max-width:min(560px,70vw);text-align:center;font:700 17px Arial,sans-serif;color:#fff;text-shadow:0 1px 3px #000;pointer-events:none}#gtxt div{margin:2px 0;background:rgba(0,0,0,.28);border-radius:4px;padding:2px 10px}#lb .st{color:#ffe08a;margin-left:8px;font-weight:700}#lb{width:auto;min-width:200px;max-width:340px}'; document.head.appendChild(st); })();
  function buildTexts() {
    var scr = [], seenS = {};
    TEXTS.forEach(function (t) {
      if (t.b >= 0 && BOXES[t.b]) { var el = document.createElement('div'); el.className = 'wtx'; el.textContent = t.t; tagsEl.appendChild(el); WTX.push({ el: el, b: BOXES[t.b] }); }
      else if (t.b < 0 && !seenS[t.t] && scr.length < 8) { seenS[t.t] = 1; scr.push(t.t); }
    });
    if (scr.length) { GTXT = document.createElement('div'); GTXT.id = 'gtxt'; scr.forEach(function (x) { var d = document.createElement('div'); d.textContent = x; GTXT.appendChild(d); }); document.body.appendChild(GTXT); }
  }
  function updateTexts(PV, C) {
    var shown = 0;
    for (var i = 0; i < WTX.length; i++) {
      var w = WTX[i], b = w.b, dist = Math.hypot(b.x - C[0], b.y - C[1], b.z - C[2]);
      if (dist > 70 || shown > 40) { if (w.on) { w.el.style.display = 'none'; w.on = false; } continue; }
      var v = [b.x, b.y + b.h / 2 + 1, b.z], cx = PV[0] * v[0] + PV[4] * v[1] + PV[8] * v[2] + PV[12], cy = PV[1] * v[0] + PV[5] * v[1] + PV[9] * v[2] + PV[13], cw = PV[3] * v[0] + PV[7] * v[1] + PV[11] * v[2] + PV[15];
      if (cw <= 0) { if (w.on) { w.el.style.display = 'none'; w.on = false; } continue; }
      w.on = true; shown++; w.el.style.display = 'block'; w.el.style.left = ((cx / cw * .5 + .5) * innerWidth) + 'px'; w.el.style.top = ((1 - (cy / cw * .5 + .5)) * innerHeight) + 'px';
    }
  }
  /* ---------- leaderboard: the game's own leaderstats (Coins, Kills, ...) next to every name, shared between players through the server ---------- */
  var lastStatsJson = '', lastStatsSent = 0, boardSig = '';
  setInterval(function () {
    if (!RT || !me) return;
    var s = null; try { s = RT.stats(); } catch (e) { s = null; } if (!s) return;
    var js = JSON.stringify(s), now = performance.now();
    me.stats = s;
    if ((js !== lastStatsJson || now - lastStatsSent > 5000) && ws && ws.readyState === 1) { ws.send(JSON.stringify({ t: 'ls', v: s })); lastStatsJson = js; lastStatsSent = now; }
    var sig = Object.keys(players).map(function (k) { return JSON.stringify(players[k].stats || null); }).join('|'); if (sig !== boardSig) { boardSig = sig; refreshBoard(); }
  }, 600);

  /* ---------- start ---------- */
  fetch('/api/me', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
    if (!j.user) return fatal('You need to log in to Nyxo first.<br>' + BACK);
    buildBoard(); $('ltxt').textContent = 'Loading ' + (PLACE === '0' ? 'Baseplate' : 'place ' + PLACE) + '...'; loadMap().then(connect); requestAnimationFrame(frame);
    setTimeout(function () { if (!loaded) hideLoading(); }, 12000);     // never get stuck on the loading screen
  }).catch(function () { fatal('Could not reach the Nyxo server.<br>' + BACK); });
  function buildBoard() { refreshBoard(); }
  /* (the old window.__nyxoClient debug handle was removed: it handed the console the player object and the socket) */
})();
