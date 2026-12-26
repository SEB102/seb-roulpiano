/* AirHands : détection des mains et des doigts par la caméra (MediaPipe HandLandmarker, tasks-vision 0.10.35, licence Apache 2.0).
   Fonctionne hors ligne (moteur, WebAssembly et modèle fournis dans le dossier). Demande un serveur local (voir serveur-local.js) :
   un module ES et un fichier .wasm ne se chargent pas depuis file://.

   API (objet global AirHands) :
     await AirHands.start({ deviceId })   démarre la caméra et la détection ; AirHands.stop() l'arrête
     AirHands.on(fn)                      fn(frame) à chaque image analysée ; renvoie une fonction qui désabonne
     AirHands.latest                      dernière image analysée (voir ci-dessous)
     AirHands.config                      réglages modifiables à chaud : swap, mirror, smooth, minCutoff, beta, numHands, minDetect, minPresence, minTrack
     AirHands.togglePanel()               affiche ou masque le panneau (aperçu caméra + squelette + mesures)
     AirHands.status                      { running, fps, frames, delegate, error }
     AirHands.toScene(hand, geom)         21 points { en unités de la scène 3D } pour dessiner la main au-dessus du clavier (voir config.map)
     AirHands.calibrate()                 mains posées sur les touches : fixe la distance caméra–main qui correspond à la hauteur du clavier

   Une image (frame) : { t, w, h, hands: [ hand ] }
   Une main (hand) : {
     side      'L' ou 'R' : main GAUCHE ou DROITE du joueur (corrigée par config.swap, voir plus bas) ; score : confiance de la détection
     lm        21 points normalisés { x, y, z } (x, y entre 0 et 1 dans l'image ; z = profondeur relative au poignet, même échelle que x) — lissés
     world     21 points en mètres { x, y, z } (origine = centre de la main) — lissés
     palm      centre de la paume (moyenne du poignet et des quatre articulations de base), normalisé
     span      écartement pouce–auriculaire en millimètres
     fingers   [ 1 à 5 ] pour pouce (1) … auriculaire (5) : { f, tip (normalisé), tipW (mètres), mcp, pip, dip, extension (0 = replié, 1 = tendu) }
   }
   Numéros de points : 0 poignet ; pouce 1–4 ; index 5–8 ; majeur 9–12 ; annulaire 13–16 ; auriculaire 17–20 (bouts : 4, 8, 12, 16, 20).

   Réglages fixes (les bons, choisis à l'écran) : config.swap = false, aperçu en miroir, lissage, mode d'affichage « plat » (config.map.cam), hauteur automatique.
   config.swap = true inverse main gauche / droite si, avec une autre caméra, les pouces sont du mauvais côté. */
const AirHands = (() => {
  const CONN = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  const FING = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];   // points de chaque doigt, de la base au bout
  const status = { running: false, fps: 0, frames: 0, delegate: '', error: '', injected: false };
  const BASE = ((typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || (typeof location !== 'undefined' ? location.href : '')).split('?')[0].replace(/[^/]*$/, '');   // dossier du moteur et du modèle
  const config = { swap: false, mirror: true, smooth: true, minCutoff: 1.6, beta: 0.04, numHands: 2, minDetect: 0.5, minPresence: 0.5, minTrack: 0.5 };
  const MAP = { rot180: false, autoFlipX: false, flipY: false, flipX: true, autoHeight: true, cam: 'plat', xa: 0.08, xb: 0.92, vfov: 48, dist0: 0.55, hBase: 0.4, y0: 0.62, zRest: 0.8, plane: 0.7, floor: 0.3, zSign: 1 };   // plane : hauteur du poignet, mains posées sur les touches   // caméra : 'dessus' (regarde le clavier d'en haut) ou 'face' (en face du joueur) ; xa–xb : partie de l'image qui couvre le clavier ; vfov : champ vertical (°) ; dist0 : distance caméra–main (m) quand la main est sur les touches
  config.map = MAP;
  const KEY = 'seb-airpiano-camera-7';   // seuls l'appareil et la calibration sont mémorisés
  const saveCfg = () => { try { localStorage.setItem(KEY, JSON.stringify({ map: { dist0: MAP.dist0, hBase: MAP.hBase, y0: MAP.y0 }, deviceId: (sel && sel.value) || lastDevice })); } catch (e) {} };
  let lastDevice = '';
  try { const c = JSON.parse(localStorage.getItem(KEY) || 'null'); if (c) { if (c.map && c.map.dist0 > 0) { MAP.dist0 = c.map.dist0; MAP.hBase = c.map.hBase; if (c.map.y0 > 0) MAP.y0 = c.map.y0; } lastDevice = c.deviceId || ''; } } catch (e) {}
  const U = 42.55;   // unités de la scène (largeur d'une touche = 2,35 cm) par mètre

  let landmarker = null, video = null, stream = null, raf = 0, lastVideoTime = -1, listeners = [], latest = { t: 0, w: 0, h: 0, hands: [] };
  let loading = null, filters = {}, tFps = 0, nFps = 0, panel = null, cv = null, ctx = null, readout = null, sel = null;

  // ---------- filtre « 1 euro » (lissage adaptatif : peu de retard sur un geste rapide, peu de tremblement à l'arrêt) ----------
  class OneEuro {
    constructor() { this.x = null; this.dx = 0; this.t = 0; }
    static alpha(cut, dt) { const tau = 1 / (2 * Math.PI * cut); return 1 / (1 + tau / dt); }
    next(v, t) {
      if (this.x === null) { this.x = v; this.t = t; return v; }
      const dt = Math.max(1e-3, t - this.t); this.t = t;
      const d = (v - this.x) / dt; this.dx += OneEuro.alpha(1, dt) * (d - this.dx);
      const cut = config.minCutoff + config.beta * Math.abs(this.dx); this.x += OneEuro.alpha(cut, dt) * (v - this.x); return this.x;
    }
  }
  const smoothPts = (key, pts, t) => {
    if (!config.smooth) return pts.map(p => ({ x: p.x, y: p.y, z: p.z }));
    const F = filters[key] || (filters[key] = pts.map(() => [new OneEuro(), new OneEuro(), new OneEuro()]));
    return pts.map((p, i) => ({ x: F[i][0].next(p.x, t), y: F[i][1].next(p.y, t), z: F[i][2].next(p.z, t) }));
  };

  // ---------- mesures dérivées ----------
  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }), dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z, len = a => Math.hypot(a.x, a.y, a.z) || 1e-9;
  const angle = (a, b, c) => { const u = sub(a, b), v = sub(c, b); return Math.acos(Math.max(-1, Math.min(1, dot(u, v) / (len(u) * len(v))))) * 180 / Math.PI; };   // angle en b (180° = tendu)
  const derive = (lm, world, side, score, d) => {
    const fingers = FING.map((ids, i) => {
      const [a, b, c, d] = ids, w = ids.map(k => world[k]);
      const ang = [angle(world[0], w[0], w[1]), angle(w[0], w[1], w[2]), angle(w[1], w[2], w[3])];   // 3 articulations (pour le pouce : CMC, MCP, IP)
      const ext = Math.max(0, Math.min(1, (ang[1] + ang[2] - 200) / 140));   // 0 = replié, 1 = tendu (somme des deux dernières articulations de 200° à 340°)
      return { f: i + 1, tip: lm[d], tipW: world[d], mcp: ang[0], pip: ang[1], dip: ang[2], extension: +ext.toFixed(3) };
    });
    const base = [0, 5, 9, 13, 17].map(k => lm[k]), palm = { x: base.reduce((q, p) => q + p.x, 0) / 5, y: base.reduce((q, p) => q + p.y, 0) / 5, z: base.reduce((q, p) => q + p.z, 0) / 5 };
    return { side, score, d, lm, world, palm, span: Math.round(len(sub(world[4], world[20])) * 1000), fingers };
  };

  // ---------- frappe d'un doigt ----------
  // Un doigt « frappe » quand il se plie vite : la somme de ses 3 angles (points « monde ») chute d'au moins TAP.drop degrés en moins de TAP.win secondes.
  // Les angles ne dépendent pas de la place de la main dans l'image. Le doigt se réarme quand il se redéplie de TAP.rearm degrés.
  const TAP = { drop: 16, thumb: 12, rearm: 7, win: 0.35, move: 0.16, thumbMove: 0.13, lead: 0.82, wait: 0.02, fresh: 0.25, smooth: 0.5, sure: 1.35 };   // sure : au-delà de 1,35 × le seuil, une seule image suffit   // move : déplacement du bout, en longueurs de paume (≈ 9 cm)
  config.tap = TAP;
  // Calibration par doigt : seuils propres à chacun des 10 doigts, mémorisés ('R1'… → { drop, move }). Sans calibration : valeurs de TAP.
  const CAL_KEY = 'seb-airpiano-seuils-doigts-3'; let own = {}, meas = null;
  try { own = JSON.parse(localStorage.getItem(CAL_KEY) || '{}') || {}; } catch (e) {}
  const FLOOR = 1, CAP = 1.2;   // la calibration reste entre 1 et 1,2 fois le mouvement normal : plus bas, un tremblement joue ; plus haut, le doigt n'est plus reconnu
  const thr = (k, key, def) => Math.max(def * FLOOR, Math.min((own[k] && own[k][key]) || def, def * CAP));
  const thrDrop = (k, f) => thr(k, 'drop', f === 1 ? TAP.thumb : TAP.drop), thrMove = (k, f) => thr(k, 'move', f === 1 ? TAP.thumbMove : TAP.move);
  const setOwn = o => { own = o || {}; try { localStorage.setItem(CAL_KEY, JSON.stringify(own)); } catch (e) {} };
  const measure = keys => { meas = Object.fromEntries(keys.map(k => [k, { drop: [], move: [] }])); };   // enregistre l'amplitude brute de ces doigts
  // fin de mesure : 9e décile (le mouvement ample, sans le sursaut isolé)
  const measureEnd = () => { const m = meas; meas = null; const p9 = v => v.length ? v.slice().sort((a, b) => a - b)[Math.floor(v.length * 0.9)] : 0; const med = v => v.length ? v.slice().sort((a, b) => a - b)[v.length >> 1] : 0; return Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [k, { n: v.drop.length, drop: p9(v.drop), move: p9(v.move), dropMed: med(v.drop), moveMed: med(v.move) }])); };
  let tapState = {}, taps = [], down = new Set();
  // 2e critère : le bout du doigt SE DÉPLACE dans l'image, mesuré par rapport à la paume (origine : poignet ; axe : base du majeur ; unité : longueur de paume).
  // La place, la taille et la rotation de la main dans l'image ne comptent pas. Indispensable pour le pouce, qui bouge sans se plier.
  let moveState = {}, lastTap = {};
  // Repère : centre = les 4 bases des doigts, axe = la ligne de ces bases (reste visible quand les mains sont tenues à plat comme sur un clavier,
  // doigts vers la caméra : la paume, elle, s'écrase alors presque à un point), unité = taille habituelle de la paume (médiane récente).
  let palmRef = {}, palmAxis = {};
  const tipLocal = (lm, asp, tip, side) => {
    const d = (a, b) => Math.hypot((lm[b].x - lm[a].x) * asp, lm[b].y - lm[a].y), wide = d(5, 17), size = Math.max(d(0, 9), d(0, 5), d(0, 17), 1.5 * wide), H = palmRef[side] || (palmRef[side] = []);
    if (tip === 4) { H.push(size); if (H.length > 90) H.shift(); }
    const ref = median(H.length ? H : [size]);
    if (wide > 0.25 * ref || !palmAxis[side]) palmAxis[side] = { x: (lm[17].x - lm[5].x) * asp / (wide || 1e-9), y: (lm[17].y - lm[5].y) / (wide || 1e-9) };
    const a = palmAxis[side], cx = (lm[5].x + lm[9].x + lm[13].x + lm[17].x) / 4, cy = (lm[5].y + lm[9].y + lm[13].y + lm[17].y) / 4, x = (lm[tip].x - cx) * asp, y = lm[tip].y - cy;
    // y : hauteur du bout par rapport aux bases (positif = plus bas dans l'image) ; r : distance à la base de l'auriculaire (le pouce descend vers elle)
    return { u: (x * a.x + y * a.y) / ref, v: (y * a.x - x * a.y) / ref, y: y / ref, r: d(tip, 17) / ref };
  };
  // Les doigts voisins suivent toujours un peu celui qu'on bouge : après le premier seuil franchi, on attend TAP.wait secondes,
  // puis seul compte le doigt qui a le PLUS bougé (et ceux qui ont bougé presque autant, à TAP.lead près : les accords).
  let scores = {}, pend = {}, last = {};   // scores : mouvement récent de chaque doigt, en fraction de son seuil
  const note = (k, t, v) => { const H = scores[k] || (scores[k] = []); H.push({ t, v }); while (H[0].t < t - 0.4) H.shift(); };
  function fire(side, f, t) { down.add(side + f); if (!pend[side]) pend[side] = { t }; }
  function decide(t) {
    for (const side in pend) {
      const p = pend[side]; if (t - p.t < TAP.wait) continue;
      const peak = [1, 2, 3, 4, 5].map(f => Math.max(0, ...[...(scores[side + f + 'a'] || []), ...(scores[side + f + 'm'] || [])].filter(e => e.t >= p.t - 0.1).map(e => e.v))), L = last[side];
      const max = Math.max(...peak, L && t - L.t < 0.3 ? L.max : 0);   // un voisin « en retard » est comparé au doigt qui vient de frapper
      const near = peak.map((v, i) => ({ f: i + 1, v })).filter(e => e.v >= 1 && e.v >= TAP.lead * max).sort((a, b) => b.v - a.v);
      if (near.length) {
        const f = near[0].f, k = side + f;
        if (!(t - (lastTap[k] || -1) < 0.25)) { lastTap[k] = t; taps.push({ side, f, t, others: near.slice(1).map(e => e.f), hand: near.length >= 4, peak: peak.map(x => +x.toFixed(2)) }); }
      }
      last[side] = { t, max }; delete pend[side];
    }
  }
  function detectMoves(hands, t) {
    const seen = new Set();
    hands.forEach(h => { if (!h.img) return; FING.forEach((ids, i) => {
      const f = i + 1, k = h.side + f, q = tipLocal(h.img, h.asp, ids[3], h.side); seen.add(k);
      const s = moveState[k] || (moveState[k] = { p: q, rest: q, n: 0, at: null });
      s.p = { y: s.p.y + TAP.smooth * (q.y - s.p.y), r: s.p.r + TAP.smooth * (q.r - s.p.r) };
      // SEUL L'ABAISSEMENT compte : un doigt qui remonte ou qui glisse de côté ne déclenche rien
      const lowered = from => Math.max(0, s.p.y - from.y, f === 1 ? from.r - s.p.r : 0);
      s.rest = { y: Math.min(s.rest.y, s.p.y), r: f === 1 ? Math.max(s.rest.r, s.p.r) : s.p.r };   // doigt relevé : le repos le suit aussitôt
      const thr = thrMove(k, f), d = lowered(s.rest);
      (s.hist || (s.hist = [])).push({ t, p: s.p }); while (s.hist[0].t < t - TAP.fresh) s.hist.shift();
      const moved = Math.max(...s.hist.map(e => lowered(e.p))); if (meas && meas[k]) meas[k].move.push(moved);
      note(k + 'm', t, moved / thr);
      if (s.at !== null) {                                    // déjà parti : on attend qu'il revienne près de sa place de repos
        if (d < thr * 0.5) s.at = null; else if (t - s.at > 1.5) { s.at = null; s.rest = s.p; }
        return;
      }
      s.n = d >= thr ? s.n + 1 : 0;
      if (s.n >= 2 || d >= thr * TAP.sure) { s.n = 0; s.at = t; fire(h.side, f, t); }
      else if (d < thr) { const a = d < thr * 0.5 ? 0.15 : 0.04; s.rest = { y: s.rest.y + a * (s.p.y - s.rest.y), r: s.rest.r + a * (s.p.r - s.rest.r) }; }   // le repos suit les dérives lentes
    }); });
    for (const k in moveState) if (!seen.has(k)) delete moveState[k];
  }
  function detectTaps(hands, t) {
    detectMoves(hands, t);
    const seen = new Set();
    hands.forEach(h => FING.forEach((ids, i) => {   // h.raw : points « monde » NON lissés (le lissage d'affichage, lent, effacerait les frappes brèves)
      const w = ids.map(k => h.raw[k]), f = i + 1, k = h.side + f, s = tapState[k] || (tapState[k] = { hist: [], min: null }); seen.add(k);
      const a = angle(h.raw[0], w[0], w[1]) + angle(w[0], w[1], w[2]) + angle(w[1], w[2], w[3]), v = s.v = s.v === undefined ? a : s.v + TAP.smooth * (a - s.v);
      (s.recent || (s.recent = [])).push({ t, v }); while (s.recent[0].t < t - TAP.fresh) s.recent.shift();
      const fold = Math.max(...s.recent.map(e => e.v)) - v; if (meas && meas[k]) meas[k].drop.push(fold);
      note(k + 'a', t, fold / thrDrop(k, f));
      if (s.min !== null && t - s.at > 0.6) { s.min = null; s.hist = []; down.delete(k); }   // jamais bloqué plié
      if (s.min !== null) {                                   // déjà plié : on attend qu'il remonte
        s.min = Math.min(s.min, v);
        if (v - s.min >= TAP.rearm) { s.min = null; s.hist = []; down.delete(k); }
      }
      if (s.min === null) {
        s.hist.push({ t, v }); while (s.hist[0].t < t - TAP.win) s.hist.shift();
        s.n = Math.max(...s.hist.map(p => p.v)) - v >= thrDrop(k, f) ? (s.n || 0) + 1 : 0;
        if (s.n >= 2 || Math.max(...s.hist.map(p => p.v)) - v >= thrDrop(k, f) * TAP.sure) { s.n = 0; s.at = t; s.min = v; fire(h.side, f, t); }
      }
    }));
    for (const k in tapState) if (!seen.has(k)) { delete tapState[k]; delete scores[k + 'a']; delete scores[k + 'm']; down.delete(k); }
    decide(t);
    if (taps.length > 20) taps.splice(0, taps.length - 20);
  }
  const takeTaps = () => taps.splice(0);
  // mouvement d'un doigt depuis l'instant « since », en fraction de son seuil (sert à compléter un accord)
  const level = (side, f, since) => Math.max(0, ...[...(scores[side + f + 'a'] || []), ...(scores[side + f + 'm'] || [])].filter(e => e.t >= since).map(e => e.v));
  // main vue « en bout » (doigts vers la caméra, paume écrasée) : le suivi des doigts n'est plus fiable
  const endOn = () => latest.hands.some(h => { const asp = latest.w && latest.h ? latest.w / latest.h : 16 / 9, d = (a, b) => Math.hypot((h.lm[b].x - h.lm[a].x) * asp, h.lm[b].y - h.lm[a].y); return d(0, 9) < 0.5 * Math.max(d(0, 9), d(0, 5), d(0, 17), 1.5 * d(5, 17)); });

  // ---------- passage de l'image de la caméra à la scène 3D ----------
  // Position (x, y de l'image) du poignet + hauteur déduite de la taille apparente de la main (distance = foyer × longueur réelle poignet–base du majeur / longueur apparente) ;
  // la forme de la main vient des points « monde » (en mètres), donc les doigts gardent leurs vraies proportions.
  // la distance varie peu : on moyenne 5 segments de la paume (poignet–bases des doigts, largeur de la paume), puis un filtre lent (0,35 Hz) + une zone morte de 5 mm retiennent les à-coups
  // (sans cela, la hauteur estimée tremble et, vue en perspective, la main paraît avancer et reculer sans cesse)
  const PALMSEG = [[0, 5], [0, 9], [0, 13], [0, 17], [5, 17]];
  const palmHist = {}, distHist = {}, median = v => { const w = v.slice().sort((a, b) => a - b); return w[w.length >> 1]; };
  const rawDist = (lm, world, asp, side) => { let nl = 0, wl = 0; PALMSEG.forEach(([a, b]) => { nl += Math.hypot((lm[b].x - lm[a].x) * asp, lm[b].y - lm[a].y, (lm[b].z - lm[a].z) * asp); /* longueur apparente en 3D (avec la profondeur relative z, même échelle que x) : elle ne rétrécit plus quand la main se penche ou tourne */ wl += len(sub(world[b], world[a])); }); const H = palmHist[side || '?'] || (palmHist[side || '?'] = []); H.push(wl); if (H.length > 90) H.shift(); const ref = H.length >= 10 ? median(H) : wl; /* longueur de paume de référence : médiane des 90 dernières images */ const D = distHist[side || '?'] || (distHist[side || '?'] = []); D.push(0.5 / Math.tan(MAP.vfov * Math.PI / 360) * ref / Math.max(nl, 1e-4)); if (D.length > 5) D.shift(); return median(D); };
  const dFilt = {};
  const smoothDist = (side, d, t) => { const F = dFilt[side] || (dFilt[side] = { x: d, t }); const dt = Math.max(1e-3, t - F.t); F.t = t; const a = OneEuro.alpha(0.35, dt); if (Math.abs(d - F.x) > 0.005) F.x += a * (d - F.x); return F.x; };
  const handDist = h => (h.d !== undefined ? h.d : MAP.dist0);
  // Mode « à plat » (par défaut) : la main est TOUJOURS dessinée à plat au-dessus du clavier, doigts vers le fond, dos de la main vers le haut, quelle que soit l'orientation de la caméra
  // (au-dessus, en face, de côté). Le repère de la main est tiré des points eux-mêmes (poignet → base du majeur = avant ; index → auriculaire = côté) ; le côté (gauche / droite) lève
  // l'ambiguïté paume / dos. Seule la position du poignet vient de l'image ; la forme (flexion des doigts, écartement) vient des points « monde ».
  const norm = a => { const l = len(a); return { x: a.x / l, y: a.y / l, z: a.z / l }; }, cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  function toScenePlat(h, g) {
    const w = h.world, F = norm(sub(w[9], w[0])), across = sub(w[17], w[5]), R0 = h.side === 'R' ? across : { x: -across.x, y: -across.y, z: -across.z };
    const k = dot(R0, F), R = norm({ x: R0.x - k * F.x, y: R0.y - k * F.y, z: R0.z - k * F.z }), Up = cross(R, F), nx = (h.lm[0].x - MAP.xa) / (MAP.xb - MAP.xa);
    // Position : les trois mouvements de la vraie main sont repris dans le même sens, à l'échelle réelle (1 cm réel = 0,43 touche) :
    //  gauche / droite (x de l'image, retourné car la caméra regarde le joueur) → gauche / droite du clavier ;
    //  haut / bas (y de l'image, converti en mètres avec la distance) → hauteur au-dessus des touches ;
    //  rapprochement de la caméra (distance estimée) → vers le fond du clavier (la main « entre » dans l'écran) ; éloignement → vers le joueur.
    const d = handDist(h), vfield = 2 * d * Math.tan(MAP.vfov * Math.PI / 360);
    let X = g.x0 + (MAP.flipX ? 1 - nx : nx) * (g.x1 - g.x0), Y = Math.max(-0.3, Math.min(4, MAP.hBase + (MAP.y0 - h.lm[0].y) * vfield * U)), Z = Math.max(g.zEdge === undefined ? g.zBack : g.zEdge, Math.min(g.zFront, (g.zEdge === undefined ? 0 : g.zEdge) + MAP.zRest + (d - MAP.dist0) * U));   // le poignet ne dépasse JAMAIS le rebord du clavier (côté joueur) : seuls les doigts avancent sur les touches
    // Position « filmée » : on fait comme si la caméra de la vue 3D était la vraie caméra. Le poignet est placé sur le rayon qui part de la caméra 3D et passe par le point de l'écran
    // où le poignet apparaît dans l'image (en miroir) : à l'écran, la main virtuelle est donc là où est la vraie main dans l'image. La distance le long du rayon suit la distance réelle :
    // à la distance de calibration (mains posées sur les touches), le poignet est sur le plan des poignets au repos (hauteur MAP.plane) ; plus près de la caméra → plus près de la caméra 3D.
    if (g.ray) {
      const r = g.ray(MAP.flipX ? 1 - h.lm[0].x : h.lm[0].x, h.lm[0].y), t0 = (MAP.plane - r.o[1]) / r.d[1];
      if (isFinite(t0) && t0 > 0) {
        // les limites s'appliquent EN RESTANT SUR LE RAYON (la main reste au même endroit de l'écran) : le poignet ne passe pas le rebord du clavier (il remonte vers la caméra)
        // et ne descend pas sous le dessus des touches
        let t = t0 * d / MAP.dist0; const zE = g.zEdge === undefined ? g.zBack : g.zEdge;
        if (r.d[2] < 0) { const tr = (zE - r.o[2]) / r.d[2]; if (tr > 0) t = Math.min(t, tr); }
        if (r.d[1] < 0) { const tf = (MAP.floor - r.o[1]) / r.d[1]; if (tf > 0) t = Math.min(t, tf); }
        X = r.o[0] + r.d[0] * t; Y = r.o[1] + r.d[1] * t; Z = r.o[2] + r.d[2] * t;
      }
    }
    // le poignet ne monte jamais plus haut que le bout du majeur : si la main pend (bout du majeur sous le poignet), elle est relevée autour du poignet jusqu'à l'horizontale (angle de tangage annulé)
    const d12 = sub(w[12], w[0]), f12 = dot(d12, F), u12 = dot(d12, Up), al = u12 < 0 ? -Math.atan2(u12, f12) : 0, ca = Math.cos(al), sa = Math.sin(al);
    return w.map(p => { const d = sub(p, w[0]), ff = dot(d, F), uu = dot(d, Up); return [X + dot(d, R) * U, Y + (ff * sa + uu * ca) * U, Z - (ff * ca - uu * sa) * U]; });   // avant = vers le fond du clavier (z décroissant)
  }
  // Mode « image fidèle » (par défaut) : la main virtuelle a le MÊME SENS que la main réelle dans l'image. Haut de l'image = fond du clavier, bas de l'image = côté joueur ;
  // un doigt qui pointe vers le bas de l'image pointe vers le joueur. Seuls les points normalisés (x, y de l'image, z = profondeur relative) sont utilisés, jamais les axes des points « monde »
  // (dont le sens varie) ; l'échelle en mètres vient de la distance caméra–main (taille apparente de la paume). Plus proche de la caméra = plus haut au-dessus du clavier.
  function toSceneImage(h, g) {
    const asp = latest.w && latest.h ? latest.w / latest.h : 16 / 9, foc = 0.5 / Math.tan(MAP.vfov * Math.PI / 360), mpn = handDist(h) / foc, k = mpn * U, L0 = h.lm[0];
    const nx = (L0.x - MAP.xa) / (MAP.xb - MAP.xa), X = g.x0 + (MAP.flipX ? 1 - nx : nx) * (g.x1 - g.x0), sx = MAP.flipX ? -1 : 1, sz = MAP.flipY ? -1 : 1;
    const Z = MAP.flipY ? g.zFront - L0.y * (g.zFront - g.zBack) : g.zBack + L0.y * (g.zFront - g.zBack);
    const Y = MAP.hBase + (MAP.autoHeight ? Math.max(-0.3, Math.min(3, (MAP.dist0 - handDist(h)) * U)) : 0);
    return h.lm.map(p => [X + (p.x - L0.x) * asp * k * sx, Y - (p.z - L0.z) * asp * k, Z + (p.y - L0.y) * k * sz]);
  }
  // rotation de 180° autour de la verticale, centrée sur le poignet : la main virtuelle fait face au clavier virtuel (doigts du côté du fond du clavier quand les doigts réels pointent vers le joueur)
  const turn = P => MAP.rot180 ? P.map(p => [2 * P[0][0] - p[0], p[1], 2 * P[0][2] - p[2]]) : P;
  function toScene(h, g) { return turn(toScene0(h, g)); }
  function toScene0(h, g) {
    if (MAP.cam === 'image') return toSceneImage(h, g);
    if (MAP.cam === 'plat') return toScenePlat(h, g);
    const face = MAP.cam === 'face', d = handDist(h), nx = (h.lm[0].x - MAP.xa) / (MAP.xb - MAP.xa);
    const fx = face ? !MAP.flipX : MAP.flipX, X = g.x0 + (fx ? 1 - nx : nx) * (g.x1 - g.x0), W0 = h.world[0]; let Y, Z;
    if (face) { Y = MAP.hBase + (0.5 - h.lm[0].y) * 6; Z = (g.zBack + g.zFront) / 2 + (d - MAP.dist0) * U * MAP.zSign; }
    else { Z = MAP.flipY ? g.zFront - h.lm[0].y * (g.zFront - g.zBack) : g.zBack + h.lm[0].y * (g.zFront - g.zBack); Y = MAP.hBase + (MAP.autoHeight ? Math.max(-0.3, Math.min(3, (MAP.dist0 - d) * U)) : 0); }   // hauteur fixe (mains sur les touches) si la hauteur automatique est décochée
    return h.world.map(w => {
      const dx = (w.x - W0.x) * U * (fx ? -1 : 1), dy = (w.y - W0.y) * U * (!face && MAP.flipY ? -1 : 1), dz = (w.z - W0.z) * U * MAP.zSign;
      return face ? [X + dx, Y - dy, Z + dz] : [X + dx, Y - dz, Z + dy];
    });
  }
  function calibrate() {
    const ds = latest.hands.map(h => handDist(h));
    if (!ds.length) return false; MAP.dist0 = ds.reduce((q, v) => q + v, 0) / ds.length; MAP.y0 = latest.hands.reduce((q, h) => q + h.lm[0].y, 0) / latest.hands.length; MAP.hBase = 0.4; saveCfg(); return true;
  }
  // image simulée (tests, démonstration sans caméra) : AirHands.inject({ t, w, h, hands }) puis AirHands.inject(null)
  function inject(fr) { status.injected = !!fr; latest = fr || { t: 0, w: 0, h: 0, hands: [] }; }

  // ---------- démarrage ----------
  async function load() {
    if (landmarker) return landmarker;
    if (loading) return loading;
    loading = (async () => {
      let vision;
      try { vision = await import(BASE + 'vision_bundle.mjs'); }
      catch (e) { throw new Error('Moteur MediaPipe non chargé (' + e.message + '). Lancer « node serveur-local.js » puis ouvrir http://localhost:8765/ : un module ES ne se charge pas depuis file://.'); }
      const fileset = await vision.FilesetResolver.forVisionTasks(BASE.replace(/\/$/, ''));
      const make = delegate => vision.HandLandmarker.createFromOptions(fileset, { baseOptions: { modelAssetPath: BASE + 'hand_landmarker.task', delegate }, runningMode: 'VIDEO', numHands: config.numHands, minHandDetectionConfidence: config.minDetect, minHandPresenceConfidence: config.minPresence, minTrackingConfidence: config.minTrack });
      try { landmarker = await make('GPU'); status.delegate = 'GPU'; }
      catch (e) { landmarker = await make('CPU'); status.delegate = 'CPU'; }
      return landmarker;
    })();
    try { return await loading; } finally { loading = null; }
  }

  async function devices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
  }

  async function start(opts = {}) {
    if (status.running) return;
    status.error = '';
    try {
      await load();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Caméra indisponible (page non sécurisée : utiliser http://localhost ou https).');
      stream = await navigator.mediaDevices.getUserMedia({ video: Object.assign({ width: { ideal: 1280 }, height: { ideal: 720 } }, opts.deviceId ? { deviceId: { exact: opts.deviceId } } : {}), audio: false });
      video = video || document.createElement('video'); video.playsInline = true; video.muted = true; video.srcObject = stream; await video.play();
      status.running = true; status.frames = 0; lastVideoTime = -1; filters = {}; tFps = performance.now(); nFps = 0;
      refreshDevices();
      raf = requestAnimationFrame(loop);
    } catch (e) { status.error = e.message || String(e); stop(); throw e; }
    finally { if (panel) uiState(); }
  }

  function stop() {
    status.running = false; cancelAnimationFrame(raf);
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null; if (video) video.srcObject = null;
    latest = { t: 0, w: 0, h: 0, hands: [] }; if (ctx) ctx.clearRect(0, 0, cv.width, cv.height);
    if (panel) uiState();
  }

  function buildHands(res, t, asp) {
    const hands = [], raws = [];
    (res.landmarks || []).forEach((raw, i) => {
      const cat = (res.handednesses && res.handednesses[i] && res.handednesses[i][0]) || (res.handedness && res.handedness[i] && res.handedness[i][0]) || { categoryName: 'Right', score: 0 };
      const rawSide = cat.categoryName === 'Left' ? 'L' : 'R', side = config.swap ? (rawSide === 'L' ? 'R' : 'L') : rawSide;
      raws.push({ side, raw: res.worldLandmarks[i], img: raw, asp });
      const lm = smoothPts(side + 'n', raw, t), world = smoothPts(side + 'w', res.worldLandmarks[i], t);
      hands.push(derive(lm, world, side, +(cat.score || 0).toFixed(3), smoothDist(side, rawDist(lm, world, asp, side), t)));
    });
    for (const k of ['L', 'R']) if (!hands.some(h => h.side === k)) { delete filters[k + 'n']; delete filters[k + 'w']; delete dFilt[k]; delete palmHist[k]; delete distHist[k]; }   // main disparue : le lissage repart de zéro à son retour
    detectTaps(raws.filter((r, i) => raws.findIndex(q => q.side === r.side) === i), t);
    return hands;
  }
  // résultat MediaPipe simulé (tests) : AirHands.feed({ landmarks, worldLandmarks, handednesses }, t, rapportLargeurHauteur) → latest
  function feed(res, t, asp) { const hands = buildHands(res, t, asp || 16 / 9); latest = { t, w: 1280, h: Math.round(1280 / (asp || 16 / 9)), hands }; status.injected = true; return latest; }
  function loop() {
    if (!status.running) return;
    raf = requestAnimationFrame(loop);
    if (!video || video.readyState < 2 || video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;
    const now = performance.now(); let res;
    try { res = landmarker.detectForVideo(video, now); } catch (e) { status.error = e.message; return; }
    const t = now / 1000, hands = buildHands(res, t, video.videoWidth / (video.videoHeight || 1));
    latest = { t, w: video.videoWidth, h: video.videoHeight, hands };
    status.frames++; nFps++; if (now - tFps > 1000) { status.fps = +(nFps * 1000 / (now - tFps)).toFixed(1); tFps = now; nFps = 0; }
    listeners.forEach(f => { try { f(latest); } catch (e) { console.error(e); } });
    if (panel && !panel.hidden) draw(now);
  }

  const on = fn => { listeners.push(fn); return () => { listeners = listeners.filter(f => f !== fn); }; };

  // ---------- panneau : aperçu caméra, squelette et mesures ----------
  const COL = { L: '#5fb4ff', R: '#ffb347' };
  function draw(now) {
    const W = cv.width, H = cv.height; ctx.save();
    if (config.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.fillStyle = '#05060d'; ctx.fillRect(0, 0, W, H);   // image de la caméra masquée : on ne montre que les mains
    for (const h of latest.hands) {
      const col = COL[h.side], P = h.lm.map(p => [p.x * W, p.y * H]);
      ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.beginPath();
      CONN.forEach(([a, b]) => { ctx.moveTo(P[a][0], P[a][1]); ctx.lineTo(P[b][0], P[b][1]); }); ctx.stroke();
      P.forEach(([x, y], i) => { ctx.fillStyle = [4, 8, 12, 16, 20].includes(i) ? '#fff' : col; ctx.beginPath(); ctx.arc(x, y, [4, 8, 12, 16, 20].includes(i) ? 5 : 3, 0, 7); ctx.fill(); });
    }
    for (const h of latest.hands) h.fingers.forEach(f => { if (latest.t - (lastTap[h.side + f.f] || -1) < 0.4) { ctx.strokeStyle = '#3dff7a'; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(f.tip.x * W, f.tip.y * H, 13, 0, 7); ctx.stroke(); } });
    ctx.restore();
    for (const h of latest.hands) {   // numéros des doigts au bout (hors miroir : le texte ne doit pas être retourné)
      h.fingers.forEach(f => { const x = (config.mirror ? 1 - f.tip.x : f.tip.x) * W, y = f.tip.y * H; ctx.fillStyle = '#10121f'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.font = '700 15px -apple-system, sans-serif'; ctx.textAlign = 'center'; ctx.strokeText(f.f, x, y - 10); ctx.fillText(f.f, x, y - 10); });
    }
  }
  async function refreshDevices() {
    if (!sel) return; const cur = sel.value || lastDevice; const list = await devices();
    sel.innerHTML = list.map((d, i) => '<option value="' + d.deviceId + '">' + (d.label || 'Caméra ' + (i + 1)) + '</option>').join(''); if (cur && list.some(d => d.deviceId === cur)) sel.value = cur;
  }
  function uiState() { const b = panel.querySelector('[data-a="go"]'); b.textContent = status.running ? '■ Arrêter la caméra' : '▶ Démarrer la caméra'; b.classList.toggle('pressed', status.running);
    // caméra en marche : il ne reste que les mains et ✕ (les commandes reviennent si la caméra s'arrête)
    b.parentNode.style.display = status.running ? 'none' : 'flex'; readout.hidden = status.running; panel.querySelector('b').style.visibility = 'hidden'; if (!status.running && status.error) readout.textContent = status.error; }
  function buildPanel() {
    panel = document.createElement('div'); panel.id = 'airhands'; panel.hidden = true;
    panel.style.cssText = 'position:fixed;left:12px;top:12px;z-index:30;width:200px;max-width:calc(100vw - 24px);background:rgba(16,18,31,.96);border:1px solid #2a3050;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.5);color:#e8ebf7;font:13px/1.35 -apple-system,Segoe UI,sans-serif;padding:10px';
    panel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px"><b style="flex:1">Mains par caméra (MediaPipe)</b><button data-a="x" title="Masquer le panneau">✕</button></div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px"><select data-a="dev" style="flex:1;min-width:120px"></select><button data-a="go">▶ Démarrer la caméra</button></div>'
      + '<div style="display:none"><button data-a="cal" title="Poser les mains sur les touches, puis cliquer : fixe la hauteur du clavier dans la scène 3D">calibrer (mains sur les touches)</button></div>'
      + '<canvas width="320" height="180" style="position:static;inset:auto;height:auto;width:100%;border-radius:8px;background:#05060d;display:block"></canvas>'
      + '<pre style="margin:0;max-height:180px;overflow:auto;font:11px/1.3 ui-monospace,Menlo,monospace;white-space:pre-wrap;color:#c9d0ee"></pre>';
    document.body.appendChild(panel);
    cv = panel.querySelector('canvas'); ctx = cv.getContext('2d'); readout = panel.querySelector('pre'); sel = panel.querySelector('[data-a="dev"]');
    panel.querySelector('[data-a="x"]').onclick = () => { panel.hidden = true; };
    panel.querySelector('[data-a="go"]').onclick = async () => { if (status.running) { stop(); return; } readout.textContent = 'Chargement du moteur…'; try { await start({ deviceId: sel.value || undefined }); } catch (e) { readout.textContent = status.error; } };
    panel.querySelector('[data-a="cal"]').onclick = () => { readout.textContent = calibrate() ? 'Calibré : ' + MAP.dist0.toFixed(2) + ' m de la caméra aux mains posées sur les touches.' : 'Aucune main vue : poser les mains devant la caméra.'; };
    refreshDevices();
  }
  // un seul clic : ouvre le panneau ET démarre la caméra (appareil mémorisé) ; un second clic arrête la caméra et ferme le panneau
  // page ouverte par double-clic (file://) : le moteur ne peut pas se charger. Si le serveur local tourne déjà, on bascule tout de suite sur http://localhost:8765/ ; sinon on explique quoi faire.
  async function viaServeur() {
    if (location.protocol !== 'file:') return false;
    let up = false; try { await fetch('http://localhost:8765/', { mode: 'no-cors' }); up = true; } catch (e) {}
    if (up) { location.href = 'http://localhost:8765/'; return true; }
    togglePanel(true); readout.textContent = 'La page est ouverte comme un fichier (file://) : le module caméra a besoin du serveur local.\nDouble-cliquez sur « Lancer SEB-AIRPIANO.command » (dans le dossier de l’app), ou lancez « node serveur-local.js » puis ouvrez http://localhost:8765/'; return true;
  }
  async function toggle() {
    if (await viaServeur()) return;
    if (status.running) { stop(); togglePanel(false); return; }
    togglePanel(true); readout.textContent = 'Chargement du moteur…';
    try { await start({ deviceId: (sel && sel.value) || lastDevice || undefined }); saveCfg(); } catch (e) { readout.textContent = status.error; }
  }
  function togglePanel(force) { if (!panel) buildPanel(); panel.hidden = force === undefined ? !panel.hidden : !force; if (!panel.hidden) { refreshDevices(); uiState(); } return !panel.hidden; }

  return { endOn, measure, measureEnd, setOwn, get own() { return own; }, takeTaps, level, isDown: (side, f) => down.has(side + f), start, stop, on, devices, toggle, togglePanel, toScene, calibrate, inject, feed, config, status, get active() { return status.running || status.injected; }, get latest() { return latest; }, CONN, FING };
})();
