/* Nyxo Bulk Import  -  drop in a pile of Roblox Studio exports (.obj / .mtl / textures / thumbnails, loose files, folders or .zip)
 * and it works out what goes with what: mesh <-> .mtl <-> texture <-> thumbnail, a name, and a guessed item type.
 * You review one table, then press Import and every item is uploaded to /api/admin/items.
 *
 * Two halves in one file:
 *   BulkCore   pure logic (grouping / matching / naming / type guessing), no DOM, unit-testable in Node
 *   BulkImport the admin-panel UI (BulkImport.mount(element))
 */
(function (global) {
  'use strict';

  /* =============================================================== CORE */
  var IMG_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
  var TEX_TOK = ['tex', 'texture', 'textures', 'diffuse', 'diff', 'albedo', 'basecolor', 'color', 'colour', 'col', 'map', 'skin', 'uv', 'kd', 'surface', 'surfaceappearance'];
  var THUMB_TOK = ['thumb', 'thumbnail', 'thumbnails', 'icon', 'preview', 'render', 'cover', 'catalog', 'pic', 'picture', 'screenshot'];
  var MESH_TOK = ['mesh', 'meshpart', 'model', 'obj', 'handle', 'export', 'accessory', 'part'];
  var ROLE_TOK = TEX_TOK.concat(THUMB_TOK, MESH_TOK);

  var TYPE_RULES = [   /* first rule that hits wins; tokens are lowercase words from the file name */
    ['Left Leg', 'leftleg'],
    ['Right Leg', 'rightleg korblox'],
    ['Hair', 'hair wig ponytail pigtails pigtail mohawk afro braid braids bun curls locks dreads dreadlocks bangs'],
    ['Face Accessory', 'glasses sunglasses shades goggles mask mustache moustache beard eyepatch visor monocle specs eyes eyebrows nose'],
    ['Neck', 'scarf necklace tie bowtie collar chain pendant lei bandana cravat choker'],
    ['Gear', 'sword katana blade axe hammer staff wand gun rifle pistol blaster bow arrow spear shield torch lantern pickaxe tool knife dagger mace scythe trident flashlight umbrella broom trumpet guitar gear sabre saber cannon bat'],
    ['Back', 'wings wing backpack cape quiver jetpack sack bag tail cloak'],
    ['Waist', 'belt waist fanny tutu holster skirt'],
    ['Front', 'apron sash bib front'],
    ['Shoulder', 'pauldron pauldrons shoulder shoulders epaulette parrot pet'],
    ['Hat', 'hat cap helmet crown fedora beanie horns halo headphones headband tophat tiara beret hood bucket bonnet cowboy hardhat visor topper antlers antenna']
  ].map(function (r) { return [r[0], r[1].split(' ')]; });

  function ext(n) { var m = /\.([a-z0-9]+)$/i.exec(n || ''); return m ? m[1].toLowerCase() : ''; }
  function base(n) { return String(n || '').replace(/^.*[\\/]/, ''); }
  function stem(n) { return base(n).replace(/\.[a-z0-9]+$/i, ''); }
  function dirOf(p) { p = String(p || '').replace(/\\/g, '/'); var i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i).toLowerCase(); }
  function tokens(name) {
    return stem(name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2')
      .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }
  function cleanTokens(name) {   /* the identifying words: file name minus role words (texture, mesh, thumb ...) */
    var t = tokens(name), c = t.filter(function (x) { return ROLE_TOK.indexOf(x) < 0; });
    return c.length ? c : t;
  }
  function imageRole(name) {
    var t = tokens(name);
    if (t.some(function (x) { return THUMB_TOK.indexOf(x) >= 0; })) return 'thumb';
    return 'tex';   /* untagged images are assumed to be the texture */
  }
  function prettyName(name) {
    var t = cleanTokens(name).map(function (x) { return /^\d+$/.test(x) && x.length >= 6 ? '' : x.charAt(0).toUpperCase() + x.slice(1); }).filter(Boolean);
    var s = t.join(' ').trim();
    return (s || stem(name) || 'Item').slice(0, 50);
  }
  function guessType(name) {
    var t = tokens(name), joined = t.join('');
    for (var i = 0; i < TYPE_RULES.length; i++) {
      var words = TYPE_RULES[i][1];
      for (var j = 0; j < words.length; j++) {
        if (t.indexOf(words[j]) >= 0 || (words[j].length >= 5 && joined.indexOf(words[j]) >= 0)) return { type: TYPE_RULES[i][0], sure: true };
      }
    }
    return { type: 'Hat', sure: false };
  }

  /* how well does an image's name fit a mesh's name?  0..100, plus a bonus for sitting in the same folder */
  function similarity(imgRec, meshRec) {
    var a = cleanTokens(imgRec.name), b = cleanTokens(meshRec.name), s = 0;
    var ja = a.join(' '), jb = b.join(' ');
    if (ja === jb) s = 100;
    else if (ja.indexOf(jb) === 0 || jb.indexOf(ja) === 0) s = 80;
    else {
      var common = a.filter(function (x) { return b.indexOf(x) >= 0; }).length, uni = a.length + b.length - common;
      s = uni ? Math.round(70 * common / uni) : 0;
    }
    if (s > 0 && imgRec.dir === meshRec.dir) s += 15;
    return s;
  }

  function parseMtl(text) {
    var out = { maps: [], kd: null };
    String(text || '').split(/\r?\n/).forEach(function (l) {
      l = l.trim(); var m;
      if ((m = /^map_Kd\s+(.+)$/i.exec(l))) { var parts = m[1].trim().split(/\s+/); out.maps.push(base(parts[parts.length - 1])); }
      else if ((m = /^Kd\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)/.exec(l)) && !out.kd) out.kd = [+m[1], +m[2], +m[3]];
    });
    return out;
  }
  function kdToHex(kd) {
    if (!kd || kd.some(function (x) { return !isFinite(x); })) return null;
    if (kd[0] > 0.97 && kd[1] > 0.97 && kd[2] > 0.97) return null;   /* white = "no colour set" */
    return '#' + kd.map(function (x) { return ('0' + Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16)).slice(-2); }).join('');
  }
  function objMtllib(text) { var m = /^mtllib\s+(.+)$/im.exec(String(text || '').slice(0, 4000)); return m ? base(m[1].trim()) : null; }

  /* files: [{name, path, dir, kind:'obj'|'mtl'|'image'|'other', objText?, mtlText?}]  ->  { rows, orphans, ignored } */
  function group(files) {
    var meshes = files.filter(function (f) { return f.kind === 'obj'; });
    var mtls = files.filter(function (f) { return f.kind === 'mtl'; });
    var imgs = files.filter(function (f) { return f.kind === 'image'; });
    var ignored = files.filter(function (f) { return f.kind === 'other'; });
    var byBase = {}; imgs.forEach(function (i) { byBase[base(i.name).toLowerCase()] = i; byBase[stem(i.name).toLowerCase()] = byBase[stem(i.name).toLowerCase()] || i; });

    var rows = meshes.map(function (m, n) {
      return { id: n + 1, mesh: m, mtl: null, tex: null, thumb: null, via: {}, color: null };
    });

    /* 1. mesh -> .mtl (mtllib line, else same name) -> texture (map_Kd) : the most reliable link */
    rows.forEach(function (r) {
      var lib = objMtllib(r.mesh.objText), mtl = null;
      if (lib) mtl = mtls.filter(function (x) { return base(x.name).toLowerCase() === lib.toLowerCase(); }).sort(function (a, b) { return (b.dir === r.mesh.dir) - (a.dir === r.mesh.dir); })[0] || null;
      if (!mtl) mtl = mtls.filter(function (x) { return stem(x.name).toLowerCase() === stem(r.mesh.name).toLowerCase(); }).sort(function (a, b) { return (b.dir === r.mesh.dir) - (a.dir === r.mesh.dir); })[0] || null;
      if (!mtl) { var near = mtls.filter(function (x) { return x.dir === r.mesh.dir && similarity(x, r.mesh) >= 95; })[0]; if (near) mtl = near; }
      if (mtl) {
        r.mtl = mtl; r.via.mtl = true;
        var p = parseMtl(mtl.mtlText);
        for (var i = 0; i < p.maps.length && !r.tex; i++) {
          var hit = byBase[p.maps[i].toLowerCase()] || byBase[stem(p.maps[i]).toLowerCase()];
          if (hit) { r.tex = hit; r.via.tex = 'mtl'; }
        }
        if (!r.tex) r.color = kdToHex(p.kd);
      }
    });

    /* 2. by name: best-scoring texture / thumbnail for every mesh that still lacks one */
    var texPool = imgs.filter(function (i) { return imageRole(i.name) === 'tex'; });
    var thumbPool = imgs.filter(function (i) { return imageRole(i.name) === 'thumb'; });
    rows.forEach(function (r) {
      if (!r.tex) {
        var best = null, bs = 0;
        texPool.forEach(function (i) { var s = similarity(i, r.mesh); if (s > bs) { bs = s; best = i; } });
        if (best && bs >= 40) { r.tex = best; r.via.tex = bs >= 95 ? 'name' : 'similar'; }
      }
    });
    var usedThumb = {};
    var pairs = [];
    rows.forEach(function (r) { thumbPool.forEach(function (i) { pairs.push([similarity(i, r.mesh), r, i]); }); });
    pairs.sort(function (a, b) { return b[0] - a[0]; }).forEach(function (p) {
      if (p[0] < 40 || p[1].thumb || usedThumb[p[2].path]) return;
      p[1].thumb = p[2]; usedThumb[p[2].path] = 1; p[1].via.thumb = 'name';
    });

    /* 3. leftovers: if a folder (or the whole drop) has exactly one texture nobody claimed and one mesh without a texture, they belong together */
    function claimed(i) { return rows.some(function (r) { return r.tex === i || r.thumb === i; }); }
    function lonely(scopeDir) {
      var rs = rows.filter(function (r) { return !r.tex && !r.color && (scopeDir == null || r.mesh.dir === scopeDir); });
      var is = texPool.filter(function (i) { return !claimed(i) && (scopeDir == null || i.dir === scopeDir); });
      if (rs.length === 1 && is.length === 1) { rs[0].tex = is[0]; rs[0].via.tex = 'only-pair'; }
    }
    var dirs = {}; rows.forEach(function (r) { dirs[r.mesh.dir] = 1; });
    Object.keys(dirs).forEach(function (d) { lonely(d); });
    lonely(null);
    /* one single shared texture + several meshes that have none (a texture atlas): share it */
    var unTex = rows.filter(function (r) { return !r.tex && !r.color; }), freeTex = texPool.filter(function (i) { return !claimed(i); });
    if (unTex.length > 1 && freeTex.length === 1) unTex.forEach(function (r) { r.tex = freeTex[0]; r.via.tex = 'shared'; });

    rows.forEach(function (r) {
      r.name = prettyName(r.mesh.name);
      var onlyGeneric = tokens(r.mesh.name).every(function (x) { return ROLE_TOK.indexOf(x) >= 0 || /^\d+$/.test(x) || ['untitled', 'object', 'default', 'cube', 'new', 'export', 'final'].indexOf(x) >= 0; });
      if (onlyGeneric) { var segs = String(r.mesh.path).replace(/\\/g, '/').split('/'); if (segs.length > 1) { var fn = prettyName(segs[segs.length - 2]); if (fn && !/^(assets?|models?|meshes|export|exports|files|textures)$/i.test(fn)) r.name = fn; } }
      var g = guessType(r.mesh.name); r.type = g.type; r.typeSure = g.sure;
      if (!g.sure && r.mesh.dir) { var gd = guessType(r.mesh.dir.split('/').pop()); if (gd.sure) { r.type = gd.type; r.typeSure = true; } }
    });
    var orphans = imgs.filter(function (i) { return !claimed(i); });
    return { rows: rows, orphans: orphans, ignored: ignored };
  }

  /* does a name collide with another row? make them unique ("Crown", "Crown 2") */
  function uniqueNames(rows) {
    var seen = {};
    rows.forEach(function (r) {
      var k = r.name.toLowerCase();
      if (seen[k]) { seen[k]++; var suffix = ' ' + seen[k]; r.name = r.name.slice(0, 50 - suffix.length) + suffix; } else seen[k] = 1;
    });
  }

  /* minimal zip reader (stored + deflate) using the browser's DecompressionStream */
  function readZip(buf) {
    var dv = new DataView(buf), u8 = new Uint8Array(buf), i, eocd = -1;
    for (i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65600); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) return Promise.reject(new Error('Not a valid zip'));
    var n = dv.getUint16(eocd + 10, true), p = dv.getUint32(eocd + 16, true), list = [];
    for (i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      var method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
      var name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
      list.push({ name: name, method: method, csize: csize, off: off });
      p += 46 + nlen + elen + clen;
    }
    return Promise.all(list.filter(function (e) { return !/\/$/.test(e.name) && !/(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/i.test(e.name); }).map(function (e) {
      var ln = dv.getUint16(e.off + 26, true), le = dv.getUint16(e.off + 28, true), start = e.off + 30 + ln + le, data = u8.subarray(start, start + e.csize);
      if (e.method === 0) return { name: e.name, blob: new Blob([data]) };
      if (e.method !== 8 || typeof DecompressionStream === 'undefined') return null;
      var ds = new DecompressionStream('deflate-raw');
      return new Response(new Blob([data]).stream().pipeThrough(ds)).blob().then(function (b) { return { name: e.name, blob: b }; });
    }).filter(Boolean)).then(function (a) { return a.filter(Boolean); });
  }

  var BulkCore = { group: group, guessType: guessType, prettyName: prettyName, imageRole: imageRole, parseMtl: parseMtl, tokens: tokens, similarity: similarity, uniqueNames: uniqueNames, ext: ext, base: base, dirOf: dirOf, readZip: readZip, IMG_EXT: IMG_EXT };
  global.BulkCore = BulkCore;
  if (typeof module !== 'undefined' && module.exports) { module.exports = BulkCore; return; }
  if (typeof document === 'undefined') return;

  /* =============================================================== UI */
  var $ = function (id) { return document.getElementById(id); };
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var VIA_LABEL = { mtl: 'from .mtl', name: 'same name', similar: 'similar name', 'only-pair': 'only pair', shared: 'shared', manual: 'manual' };

  function mount(host) {
    var TYPES = (global.TYPES && global.TYPES.length ? global.TYPES : ['Hat', 'Hair', 'Face Accessory', 'Neck', 'Shoulder', 'Front', 'Back', 'Waist', 'Gear'])
      .filter(function (t) { return ['T-Shirt', 'Shirt', 'Pants', 'Package', 'Headless', 'Head', 'Face', 'Torso'].indexOf(t) < 0; });
    var pool = [];          /* every file dropped so far (records) */
    var state = { rows: [], orphans: [], ignored: [], running: false };
    var urls = [];          /* object URLs to free */

    host.innerHTML =
      '<div class="panel" style="margin-bottom:18px"><h3 style="margin-top:0">Bulk import <span class="pill adm">auto-match</span></h3>' +
      '<div class="note" style="margin:0 0 10px">Drop your Roblox Studio exports here &mdash; <b>.obj</b> meshes, their <b>.mtl</b> files, textures, thumbnails, whole folders or a <b>.zip</b>. ' +
      'Nyxo pairs each mesh with its texture (via the .mtl, or by matching names), names it, guesses the type and draws the catalog picture for you.</div>' +
      '<div id="bi-drop" style="border:2px dashed var(--border);border-radius:12px;padding:26px;text-align:center;cursor:pointer;background:var(--surface)">' +
      '<b>Drop files or folders here</b><div class="note" style="margin:6px 0 10px">or</div>' +
      '<button class="btn alt" id="bi-pf" type="button">Choose files</button> <button class="btn alt" id="bi-pd" type="button">Choose a folder</button>' +
      '<input id="bi-f" type="file" multiple hidden accept=".obj,.mtl,.zip,.png,.jpg,.jpeg,.webp,.gif"><input id="bi-d" type="file" webkitdirectory multiple hidden></div>' +
      '<div id="bi-sum" class="note" style="margin-top:12px"></div><div id="bi-tools" hidden class="tools" style="margin:10px 0 0">' +
      '<span class="note" style="margin:0">Price for all (R$)</span><input id="bi-price" type="number" min="0" value="0" style="width:90px">' +
      '<label style="margin:0"><input type="checkbox" id="bi-sale" checked style="width:auto;height:auto"> On sale</label>' +
      '<button class="btn" id="bi-go" type="button">Import all</button><button class="btn alt" id="bi-clear" type="button">Clear</button></div>' +
      '<div class="tw" id="bi-tw" hidden style="margin-top:12px"><table><thead><tr><th></th><th>Mesh</th><th>Name</th><th>Type</th><th>Texture</th><th>Thumbnail</th><th>R$</th><th>Status</th></tr></thead><tbody id="bi-body"></tbody></table></div>' +
      '<div id="bi-orph" class="note" style="margin-top:10px"></div></div>';

    var drop = $('bi-drop');
    $('bi-pf').onclick = function (e) { e.stopPropagation(); $('bi-f').click(); };
    $('bi-pd').onclick = function (e) { e.stopPropagation(); $('bi-d').click(); };
    $('bi-f').onchange = function () { add(Array.prototype.map.call(this.files, function (f) { return { name: f.name, path: f.webkitRelativePath || f.name, blob: f }; })); this.value = ''; };
    $('bi-d').onchange = function () { add(Array.prototype.map.call(this.files, function (f) { return { name: f.name, path: f.webkitRelativePath || f.name, blob: f }; })); this.value = ''; };
    ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.style.borderColor = 'var(--accent, #2a8)'; }); });
    ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.style.borderColor = ''; }); });
    drop.addEventListener('drop', function (e) {
      var items = e.dataTransfer && e.dataTransfer.items, out = [], pending = [];
      if (items && items.length && items[0].webkitGetAsEntry) {
        for (var i = 0; i < items.length; i++) { var en = items[i].webkitGetAsEntry(); if (en) pending.push(walk(en, '', out)); }
        Promise.all(pending).then(function () { add(out); });
      } else add(Array.prototype.map.call(e.dataTransfer.files, function (f) { return { name: f.name, path: f.name, blob: f }; }));
    });
    function walk(entry, prefix, out) {
      return new Promise(function (ok) {
        if (entry.isFile) entry.file(function (f) { out.push({ name: f.name, path: prefix + f.name, blob: f }); ok(); }, ok);
        else if (entry.isDirectory) {
          var rd = entry.createReader(), all = [];
          (function more() { rd.readEntries(function (es) { if (!es.length) { Promise.all(all.map(function (c) { return walk(c, prefix + entry.name + '/', out); })).then(ok); return; } all = all.concat(Array.prototype.slice.call(es)); more(); }, ok); })();
        } else ok();
      });
    }

    /* ---- intake: expand zips, read text of .obj/.mtl, classify ---- */
    function add(list) {
      if (!list.length) return;
      $('bi-sum').textContent = 'Reading ' + list.length + ' file' + (list.length === 1 ? '' : 's') + '...';
      var expand = list.map(function (f) {
        if (ext(f.name) !== 'zip') return Promise.resolve([f]);
        return f.blob.arrayBuffer().then(readZip).then(function (es) {
          var root = stem(f.name);
          return es.map(function (e) { return { name: base(e.name), path: root + '/' + e.name, blob: e.blob }; });
        }).catch(function () { return [{ name: f.name, path: f.path, blob: f.blob, bad: 'zip' }]; });
      });
      Promise.all(expand).then(function (nested) {
        var flat = [].concat.apply([], nested).filter(function (f) { return !/(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/i.test(f.path); });
        return Promise.all(flat.map(function (f) {
          var e = ext(f.name), rec = { name: f.name, path: f.path.replace(/\\/g, '/'), blob: f.blob, kind: 'other' };
          rec.dir = dirOf(rec.path);
          if (e === 'obj') { rec.kind = 'obj'; return f.blob.text().then(function (t) { rec.objText = t; return rec; }); }
          if (e === 'mtl') { rec.kind = 'mtl'; return f.blob.text().then(function (t) { rec.mtlText = t; return rec; }); }
          if (IMG_EXT.indexOf(e) >= 0) rec.kind = 'image';
          return Promise.resolve(rec);
        }));
      }).then(function (recs) {
        var have = {}; pool.forEach(function (r) { have[r.path + '|' + r.blob.size] = 1; });
        recs.forEach(function (r) { if (!have[r.path + '|' + r.blob.size]) pool.push(r); });
        regroup();
      });
    }

    function regroup() {
      var old = {}; state.rows.forEach(function (r) { if (r.status === 'done') old[r.mesh.path] = r; });
      var res = group(pool);
      res.rows = res.rows.filter(function (r) { return !old[r.mesh.path]; });   /* keep finished ones out of the re-match */
      uniqueNames(res.rows);
      res.rows.forEach(function (r) { r.price = null; r.status = ''; r.preview = null; });
      state.rows = res.rows; state.orphans = res.orphans; state.ignored = res.ignored;
      render();
      state.rows.forEach(function (r) { preview(r); rigPreview(r); });
    }

    /* ---- catalog picture: draw the mesh with its texture through the site's own renderer ---- */
    function blobUrl(b) { var u = URL.createObjectURL(b); urls.push(u); return u; }
    function meshUrl(r) { return r.vf && global.vFlipText && r.mesh.objText ? blobUrl(new Blob([global.vFlipText(r.mesh.objText)], { type: 'text/plain' })) : blobUrl(r.mesh.blob); }
    function rigPreview(r) {   /* the item worn on the R6 rig, for the table + the big viewer */
      var AR = global.AvatarRenderer; if (!AR || !AR.supported) return;
      var tk = r.rtoken = (r.rtoken || 0) + 1;
      var o = AR.outfit({}, [{ type: r.type, render: { meshUrl: meshUrl(r), textureUrl: r.tex ? blobUrl(r.tex.blob) : (typeof uvTest === 'function' ? uvTest() : null), offset: { x: 0, y: 0, z: 0 }, scale: 1, rot: 0, color: r.color || null } }]);
      AR.thumb(o, { w: 150, h: 190, mode: 'full' }).then(function (u) { if (tk !== r.rtoken) return; r.rigThumb = u || null; paint(r); });
    }
    function dataToBlob(du) { var m = /^data:([^;,]+)?(;base64)?,(.*)$/.exec(du), bin = atob(m[3]), a = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return new Blob([a], { type: m[1] || 'image/png' }); }
    function openViewer(r) {
      if (!global.assetLoader || !r.mesh.objText) return;
      var orig = r.tex ? blobUrl(r.tex.blob) : null;
      global.assetLoader({ name: r.mesh.name, type: r.type, obj: r.mesh.objText, texture: orig, color: r.color || null, vf: r.vf ? 1 : 0 }).then(function (x) {
        if (!x) return;
        r.vf = x.vf;
        if (x.texture && x.texture !== orig && x.texture.indexOf('data:') === 0) { var b = dataToBlob(x.texture); r.tex = { name: 'texture.' + ((b.type.split('/')[1] || 'png').replace('jpeg', 'jpg')), blob: b, path: 'texture', dir: r.mesh.dir }; r.color = null; }
        preview(r); rigPreview(r);
      });
    }
    function preview(r) {
      var token = r.ptoken = (r.ptoken || 0) + 1;
      if (r.thumb) { r.preview = blobUrl(r.thumb.blob); paint(r); return; }
      var AR = global.AvatarRenderer;
      if (!AR || !AR.supported) { r.preview = null; paint(r); return; }
      r.preview = 'wait'; paint(r);
      var o = AR.outfit({}, [{ type: r.type, render: { meshUrl: meshUrl(r), textureUrl: r.tex ? blobUrl(r.tex.blob) : (typeof uvTest === 'function' ? uvTest() : null), offset: { x: 0, y: 0, z: 0 }, scale: 1, rot: 0, color: r.color || null } }], { itemOnly: true });
      AR.thumb(o, { w: 420, h: 420 }).then(function (u) { if (token !== r.ptoken) return; r.preview = u || null; r.rendered = u || null; paint(r); });
    }
    function paint(r) {
      var el = document.querySelector('#bi-body tr[data-id="' + r.id + '"] .bi-pv'); if (!el) return;
      var pic = r.rigThumb || (r.preview !== 'wait' ? r.preview : null);
      el.innerHTML = pic ? '<img alt="" src="' + esc(pic) + '" title="Click to view on the R6 rig" style="width:' + (r.rigThumb ? 48 : 56) + 'px;height:' + (r.rigThumb ? 60 : 56) + 'px;object-fit:contain;background:#2a2d33;border-radius:6px;cursor:pointer">' : r.preview === 'wait' ? '<span class="note">...</span>' : '<span class="note" title="WebGL is off and no thumbnail was matched">no picture</span>';
      if (r.mesh.objText) { el.style.cursor = 'pointer'; el.onclick = function () { openViewer(r); }; }
    }

    /* ---- the review table ---- */
    function imgOptions(sel, none) {
      var imgs = pool.filter(function (p) { return p.kind === 'image'; });
      return '<option value="">' + none + '</option>' + imgs.map(function (i) { return '<option value="' + esc(i.path) + '"' + (sel === i ? ' selected' : '') + '>' + esc(i.path) + '</option>'; }).join('');
    }
    function render() {
      var rows = state.rows, withTex = rows.filter(function (r) { return r.tex; }).length;
      $('bi-tools').hidden = !rows.length; $('bi-tw').hidden = !rows.length;
      var parts = [];
      if (rows.length) parts.push('<b>' + rows.length + '</b> item' + (rows.length === 1 ? '' : 's') + ' found &middot; ' + withTex + ' with a texture' + (rows.length - withTex ? ' &middot; <b style="color:#c4281c">' + (rows.length - withTex) + ' without</b> (flat colour)' : ''));
      else parts.push(pool.length ? 'No <b>.obj</b> meshes in what you dropped.' : '');
      if (state.ignored.length) parts.push(state.ignored.length + ' file' + (state.ignored.length === 1 ? '' : 's') + ' ignored (' + esc(Array.from(new Set(state.ignored.map(function (f) { return '.' + ext(f.name); }))).join(', ')) + ' &mdash; only .obj meshes can be rendered by the avatar system; export as OBJ from Studio)');
      $('bi-sum').innerHTML = parts.join(' &middot; ');
      $('bi-body').innerHTML = rows.map(function (r) {
        return '<tr data-id="' + r.id + '"><td class="bi-pv"></td>' +
          '<td style="min-width:110px;font-size:12px" title="' + esc(r.mesh.path) + '"><span class="note" style="margin:0">' + esc(r.mesh.name) + '</span>' + (r.mtl ? '<br><span class="note" style="margin:0">+ ' + esc(base(r.mtl.name)) + '</span>' : '') + '</td>' +
          '<td><input data-f="name" value="' + esc(r.name) + '" maxlength="50" style="min-width:120px;width:150px"></td>' +
          '<td><select data-f="type">' + TYPES.map(function (t) { return '<option' + (t === r.type ? ' selected' : '') + '>' + esc(t) + '</option>'; }).join('') + '</select>' + (r.typeSure ? '' : '<div class="note" style="margin:2px 0 0">guess</div>') + '</td>' +
          '<td><select data-f="tex" style="max-width:120px">' + imgOptions(r.tex, r.color ? 'flat colour ' + r.color : '(none)') + '</select>' + (r.via.tex ? '<div class="note" style="margin:2px 0 0">' + VIA_LABEL[r.via.tex] + '</div>' : '') + '</td>' +
          '<td><select data-f="thumb" style="max-width:120px">' + imgOptions(r.thumb, '(auto-render)') + '</select></td>' +
          '<td><input data-f="price" type="number" min="0" placeholder="' + esc($('bi-price').value || 0) + '" value="' + (r.price == null ? '' : r.price) + '" style="width:70px"></td>' +
          '<td class="bi-st">' + statusHtml(r) + '</td></tr>';
      }).join('');
      rows.forEach(paint);
      var o = state.orphans;
      $('bi-orph').innerHTML = o.length ? '<b>' + o.length + ' image' + (o.length === 1 ? '' : 's') + ' not used:</b> ' + o.map(function (i) { return esc(i.path); }).join(', ') + '. Pick them in a row&rsquo;s Texture / Thumbnail menu if they belong to something.' : '';
    }
    function statusHtml(r) {
      if (r.status === 'done') return '<span style="color:#287f47;font-weight:700">&#10003; #' + esc(r.itemId) + '</span>';
      if (r.status === 'busy') return '<span class="note">uploading...</span>';
      if (r.status === 'err') return '<span style="color:#c4281c" title="' + esc(r.err) + '">&#10007; ' + esc(r.err) + '</span>';
      return '';
    }
    function rowOf(el) { var tr = el.closest('tr[data-id]'); if (!tr) return null; var id = +tr.dataset.id; return state.rows.filter(function (r) { return r.id === id; })[0]; }
    $('bi-body').addEventListener('change', function (e) {
      var r = rowOf(e.target), f = e.target.dataset.f; if (!r || !f) return;
      if (f === 'name') r.name = e.target.value;
      else if (f === 'price') r.price = e.target.value === '' ? null : Math.max(0, Math.floor(+e.target.value || 0));
      else if (f === 'type') { r.type = e.target.value; r.typeSure = true; preview(r); rigPreview(r); }
      else if (f === 'tex' || f === 'thumb') {
        var rec = pool.filter(function (p) { return p.path === e.target.value; })[0] || null;
        r[f] = rec; r.via[f] = rec ? 'manual' : undefined; if (f === 'tex' && rec) r.color = null;
        state.orphans = pool.filter(function (p) { return p.kind === 'image' && !state.rows.some(function (x) { return x.tex === p || x.thumb === p; }); });
        render(); preview(r); rigPreview(r);
      }
    });
    $('bi-body').addEventListener('click', function (e) { /* reserved */ });
    $('bi-clear').onclick = function () { if (state.running) return; pool = []; state.rows = []; state.orphans = []; state.ignored = []; urls.forEach(function (u) { URL.revokeObjectURL(u); }); urls = []; render(); };

    /* ---- upload ---- */
    function shrink(blob, maxBytes) {   /* an image over the server's size limit is scaled down */
      if (blob.size <= maxBytes) return Promise.resolve(blob);
      return new Promise(function (ok, no) {
        var img = new Image(), u = URL.createObjectURL(blob);
        img.onload = function () {
          var s = Math.min(1, 2048 / Math.max(img.width, img.height)), c = document.createElement('canvas');
          c.width = Math.round(img.width * s); c.height = Math.round(img.height * s); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(u); c.toBlob(function (b) { b ? ok(b) : no(new Error('Could not shrink image')); }, 'image/jpeg', 0.9);
        };
        img.onerror = function () { URL.revokeObjectURL(u); no(new Error('Unreadable image')); }; img.src = u;
      });
    }
    var MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
    function dataUrl(b, name) {   /* zip entries have no MIME type, so label them from the file name (the server checks the real bytes anyway) */
      var mime = (b.type && b.type !== 'application/octet-stream') ? b.type : (MIME[ext(name || '')] || 'application/octet-stream');
      return new Promise(function (ok, no) { var r = new FileReader(); r.onload = function () { ok(r.result.replace(/^data:[^;,]*/, 'data:' + mime)); }; r.onerror = no; r.readAsDataURL(b); });
    }
    function setStatus(r) { var td = document.querySelector('#bi-body tr[data-id="' + r.id + '"] .bi-st'); if (td) td.innerHTML = statusHtml(r); }
    function post(body) {
      return fetch('/api/admin/items', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        .then(function (res) { return res.json().catch(function () { return {}; }).then(function (j) { if (!res.ok || j.error) throw new Error(j.error || ('Server said ' + res.status)); return j; }); });
    }
    function importRow(r) {
      r.status = 'busy'; r.err = ''; setStatus(r);
      if (r.mesh.blob.size > 5 * 1048576) { r.status = 'err'; r.err = 'Mesh is over 5 MB'; setStatus(r); return Promise.resolve(); }
      var thumbSrc = r.thumb ? shrink(r.thumb.blob, 3 * 1048576).then(function (b) { return dataUrl(b, b === r.thumb.blob ? r.thumb.name : 'x.jpg'); }) : Promise.resolve(r.rendered && r.rendered.indexOf('data:') === 0 ? r.rendered : null);
      return thumbSrc.then(function (img) {
        if (!img) throw new Error('No thumbnail (WebGL is off: pick an image in the Thumbnail menu)');
        return Promise.all([dataUrl(r.mesh.blob, r.mesh.name), r.tex ? shrink(r.tex.blob, 3 * 1048576).then(function (b) { return dataUrl(b, b === r.tex.blob ? r.tex.name : 'x.jpg'); }) : null]).then(function (d) {
          var price = r.price == null ? Math.max(0, Math.floor(+$('bi-price').value || 0)) : r.price;
          return post({ name: r.name.trim() || r.mesh.name, type: r.type, price: price, onSale: $('bi-sale').checked, description: '', image: img,
            assetFile: { name: r.mesh.name, data: r.vf && global.vFlipText && r.mesh.objText ? 'data:text/plain;base64,' + btoa(unescape(encodeURIComponent(global.vFlipText(r.mesh.objText)))) : d[0] }, texture: d[1], color: r.tex ? undefined : (r.color || '#b9bcc2'), scale: 1, rot: 0, offset: { x: 0, y: 0, z: 0 } });
        });
      }).then(function (j) { r.status = 'done'; r.itemId = j.item.id; setStatus(r); }, function (e) { r.status = 'err'; r.err = e.message; setStatus(r); });
    }
    $('bi-go').onclick = function () {
      if (state.running) return;
      var todo = state.rows.filter(function (r) { return r.status !== 'done'; });
      if (!todo.length) return;
      state.running = true; $('bi-go').disabled = true;
      var i = 0, ok = 0;
      (function next() {
        if (i >= todo.length) {
          state.running = false; $('bi-go').disabled = false;
          var bad = todo.filter(function (r) { return r.status === 'err'; }).length; ok = todo.length - bad;
          $('bi-sum').innerHTML = '<b style="color:#287f47">' + ok + ' imported</b>' + (bad ? ' &middot; <b style="color:#c4281c">' + bad + ' failed</b> (hover the red text, fix, press Import all again &mdash; finished ones are skipped)' : '') + '. Next: open <b>Placement</b> on each new item to position it.';
          if (typeof global.refreshStats === 'function') global.refreshStats();
          if (typeof global.BulkImport.onDone === 'function') global.BulkImport.onDone();
          return;
        }
        var r = todo[i++]; $('bi-sum').textContent = 'Importing ' + i + ' / ' + todo.length + '...';
        importRow(r).then(next);
      })();
    };
    render();
  }
  global.BulkImport = { mount: mount };
})(typeof window !== 'undefined' ? window : globalThis);
