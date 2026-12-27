// Mode de jeu AirPiano : jouer en l'air devant la caméra, sur la partition ouverte. La partition attend le bon doigt.
// Module partagé par SEB-ROULPIANO et POUR-M-AMINE, chargé après le script principal dont il utilise les fonctions.
// La détection (moteur MediaPipe, modèle) est dans le dossier airpiano/, chargée seulement à la première activation.
const AirMode = (() => {
let on = false, loading = false, saved = null, playing0 = false;
const airReady = () => on && typeof AirHands !== 'undefined' && AirHands.active;
let airHit = new Set(), airMissed = 0, airSong = null, airHud = null;
const airFinger = n => n.finger || n.af || 0;   // doigt attendu (0 = inconnu : n'importe quel doigt de la main)
// les notes à jouer MAINTENANT (pas encore jouées) — seules elles sont signalées sur la main et le clavier
const airWanted = () => airReady() && song ? airStep(visibleHands()).filter(n => !airHit.has(n)) : null;
function airReset() { airHit = new Set(); airLit.clear(); for (const k in chords) delete chords[k]; for (const k in lastPlay) delete lastPlay[k]; }
function releaseKeys() { airReset(); airSong = null; }
const airLit = new Map();   // touches enfoncées par les doigts : midi → { main, fin }
function airKeys() { const now = performance.now(), o = {}; airLit.forEach((v, m) => { if (v.until > now) o[m] = v.h; else airLit.delete(m); }); return o; }
function airPanel() {   // compteur en bas à gauche
  airHud = document.createElement('div'); airHud.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:25;padding:8px 14px;border-radius:10px;background:rgba(16,18,31,.95);border:1px solid #2a3050;color:#e8ebf7;font:600 18px/1.4 -apple-system,sans-serif;white-space:pre;pointer-events:none';
  document.body.appendChild(airHud);
}
let endOnSince = 0, calMsg = '';
const sideName = x => x === 'R' ? 'droite' : 'gauche';
// Calibration : les dix doigts ensemble (2 s immobiles, puis 6 s de mouvements) → seuil de chaque doigt = 45 % de son amplitude
let calRun = 0, calBox = null, calBtn = null, calAuto = false, calEnd = -1e9;   // calAuto : lancée d'elle-même la toute première fois ; calEnd : fin de la dernière
const FINGERS = ['pouce', 'index', 'majeur', 'annulaire', 'auriculaire'];
function calShow(text, buttons) {
  if (!calBox) { calBox = document.createElement('div'); calBox.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:40;min-width:340px;text-align:center;padding:14px 18px;border-radius:12px;background:rgba(16,18,31,.97);border:2px solid #ffc23a;color:#e8ebf7;font:600 20px/1.45 -apple-system,sans-serif';
    const t = document.createElement('div'); t.style.whiteSpace = 'pre-line'; calBox.append(t, document.createElement('div')); document.body.appendChild(calBox); }
  calBox.hidden = false; setT(calBox.firstChild, text); const row = calBox.lastChild; row.textContent = '';
  buttons.forEach(([label, fn]) => { const b = document.createElement('button'); b.textContent = label; b.style.cssText = 'margin:10px 4px 0;padding:6px 14px;border-radius:8px;border:1px solid #2a3050;background:#252b4a;color:#e8ebf7;font:600 14px -apple-system,sans-serif;cursor:pointer'; b.onclick = fn; row.appendChild(b); });
}
function calStop() { calRun = 0; AirHands.measureEnd(); if (calBox) calBox.hidden = true; }
async function calibrateFingers() {
  if (!AirHands.active) { calShow('Démarrez d\u2019abord la caméra.', [['Fermer', calStop]]); return; }
  if (playing) pause(); stepAuto = false;
  const id = calRun = Date.now(), alive = () => calRun === id, wait = ms => new Promise(r => setTimeout(r, ms)), cancel = [['Annuler', calStop]];
  const result = {}, failed = [], keys = ['R', 'L'].flatMap(h => [1, 2, 3, 4, 5].map(f => h + f));
  calShow('Calibration\nMontrez vos mains,\npaumes face à la caméra', cancel);
  while (!AirHands.latest.hands.length) { await wait(200); if (!alive()) return; }
  for (let s = 4; s > 0; s--) { calShow('Les deux mains immobiles,\npaumes face à la caméra · ' + s, cancel); if (s === 2) AirHands.measure(keys); await wait(1000); if (!alive()) return; }
  const rest = AirHands.measureEnd();
  AirHands.measure(keys);
  for (let s = 6; s > 0; s--) { calShow('Bougez tous les doigts\nen même temps, plusieurs fois · ' + s, cancel); await wait(1000); if (!alive()) return; }
  const moved = AirHands.measureEnd();
  for (const k of keys) {
    const m = moved[k], r = rest[k];
    // doigt jugé vu si son mouvement dépasse nettement le tremblement mesuré au repos
    const okDrop = m.n >= 20 && m.drop > Math.max(12, 2 * r.dropMed), okMove = m.n >= 20 && m.move > Math.max(0.1, 2 * r.moveMed);
    if (okDrop || okMove) result[k] = { drop: okDrop ? Math.min(45, Math.max(10, +(0.45 * m.drop).toFixed(1))) : undefined, move: okMove ? Math.min(0.45, Math.max(0.09, +(0.45 * m.move).toFixed(3))) : undefined };
    else failed.push('Main ' + sideName(k[0]) + ' · ' + FINGERS[k[1] - 1]);
  }
  AirHands.setOwn(result); AirHands.takeTaps();
  // la fenêtre se ferme seule : l'application attend le premier abaissement
  calStop(); calEnd = performance.now();
  calMsg = 'Calibration terminée (' + (10 - failed.length) + ' doigts sur 10) : à vous';
}
function calButton() {
  calBtn = document.createElement('button'); calBtn.textContent = 'Calibrer mes doigts'; calBtn.style.cssText = 'position:fixed;left:12px;bottom:112px;z-index:26;padding:7px 12px;border-radius:8px;border:1px solid #2a3050;background:#252b4a;color:#e8ebf7;font:600 14px -apple-system,sans-serif;cursor:pointer';
  calBtn.onclick = calibrateFingers; document.body.appendChild(calBtn);
}
const handsEndOn = () => { if (!AirHands.endOn()) { endOnSince = 0; return false; } endOnSince = endOnSince || performance.now(); return performance.now() - endOnSince > 700; };
const NEAR = 0.7;
// Contre les rafales : un grand mouvement de toute la main ne joue rien, et après une note, la même main ne peut pas
// faire avancer la partition avant 0,35 s (les autres notes d'un accord restent acceptées).
const SWEEP = 3, REST = 0.35, lastPlay = {};   // SWEEP : 4 doigts à plus de 3 × leur seuil = c'est la main qui bouge
// Après une note, la même main doit d'abord s'immobiliser (aucun doigt en train de s'abaisser) avant d'avancer encore :
// une main qui remue ne doit pas égrener les notes. Au bout de STUCK secondes, on n'attend plus.
const CALM = 0.8, STUCK = 2;
function airCalm() {
  const t = AirHands.latest.t;
  for (const side in lastPlay) { const p = lastPlay[side];
    if (!p.calm && t - p.t > 0.1 && ([1, 2, 3, 4, 5].every(f => AirHands.level(side, f, t - 0.08) < CALM) || t - p.t > STUCK)) p.calm = true; }
}
// Accord d'une main (plusieurs doigts au même instant) : RIEN ne joue tant que tous les doigts attendus n'ont pas été vus
// s'abaisser. Ils ont 0,6 s à partir du premier geste, chacun doit atteindre son seuil, et le moins mobile d'entre eux doit
// bouger au moins 0,8 fois autant que le plus mobile des AUTRES doigts (sinon c'est la main qui bouge, pas la combinaison).
const CHORD = 1, STAND = 0.8, WAIT_CHORD = 600, chords = {};   // main → { t0, since : début du geste, until, seen : mouvement maximal par doigt }
const airNeed = due => [...new Set(due.filter(n => !airHit.has(n) && airFinger(n)).map(airFinger))];
function airChords(vis) {
  for (const side in chords) {
    const c = chords[side], due = airStep(vis).filter(n => noteHand(n) === side && !airHit.has(n) && Math.abs(n.t0 - c.t0) <= 0.03), need = airNeed(due);
    if (!need.length || performance.now() > c.until) { delete chords[side]; continue; }
    const t = AirHands.latest.t;
    [1, 2, 3, 4, 5].forEach(f => { c.seen[f] = Math.max(c.seen[f] || 0, AirHands.level(side, f, Math.max(c.since, t - 0.1))); });
    const others = [1, 2, 3, 4, 5].filter(f => !need.includes(f)).map(f => c.seen[f] || 0);
    if (!need.every(f => c.seen[f] >= CHORD && c.seen[f] >= STAND * Math.max(0, ...others))) continue;
    delete chords[side];
    lastPlay[side] = { t, t0: c.t0, calm: false };
    due.forEach(n => { if (!airHit.has(n)) airPlay(n); });
  }
}
function hideHud() { if (airHud) airHud.hidden = true; if (calBtn) calBtn.hidden = true; }
function airNotes() {   // appelée à chaque image
  if (!on || typeof AirHands === 'undefined') return;
  const active = AirHands.active;
  if (airHud) airHud.hidden = !active || !song;
  { const tb = document.getElementById('tb'), h = tb ? tb.offsetHeight : 0;   // au-dessus de la barre de commandes du bas
    if (airHud) airHud.style.bottom = h + 12 + 'px'; if (calBtn) calBtn.style.bottom = h + 112 + 'px'; }
  if (!calBtn) calButton();
  calBtn.hidden = !active;
  // la fenêtre des mains réelles : seulement pendant la calibration (et tant que la caméra n'est pas démarrée, pour ses commandes).
  // Rendue invisible plutôt que retirée, pour que la vidéo continue d'alimenter la détection.
  const camWin = document.getElementById('airhands');
  if (camWin) { const show = !active || (calBox && !calBox.hidden); camWin.style.opacity = show ? '' : '0'; camWin.style.pointerEvents = show ? '' : 'none'; }
  if (active && song && !calAuto && !calRun) { calAuto = true; if (!Object.keys(AirHands.own).length) calibrateFingers(); }   // seulement si aucune calibration n'est mémorisée
  // pendant la calibration, et une seconde après (les mains finissent de bouger), rien ne joue
  if (calRun || performance.now() - calEnd < 1000) { AirHands.takeTaps(); if (calRun) return; }
  if (!active || !song) return;
  ensurePlan();
  if (airSong !== song) { airSong = song; airReset(); }
  // PAS DE DÉFILEMENT : la partition attend sur la prochaine note (ou l'accord) ; elle n'avance que quand les bons doigts se sont abaissés
  if (playing) pause(); stepMode = false; stepAuto = false; stepAnim = null;
  const taps = AirHands.takeTaps(), vis = visibleHands();
  airCalm();
  taps.forEach(tp => {
    calMsg = '';
    if (tp.hand || (tp.peak || []).filter(v => v >= SWEEP).length >= 4) return;
    const due = airStep(vis).filter(n => noteHand(n) === tp.side), find = f => due.find(n => !airHit.has(n) && (!airFinger(n) || airFinger(n) === f));
    // quasi-égaux : le doigt attendu passe aussi s'il a franchi son seuil et bougé à au moins 70 % du plus mobile de la main
    const lv = tp.peak || [], need = airNeed(due), prev = lastPlay[tp.side];
    const early = t0 => prev && tp.t >= prev.t && (tp.t - prev.t < REST || !prev.calm) && Math.abs(t0 - prev.t0) > 0.03;
    if (need.length > 1) {   // accord : on note ce qui a bougé, airChords valide quand la combinaison est complète
      const t0 = due.find(n => !airHit.has(n)).t0;
      if (early(t0)) return;
      const c = chords[tp.side] && chords[tp.side].t0 === t0 ? chords[tp.side] : (chords[tp.side] = { t0, since: tp.t - 0.15, until: performance.now() + WAIT_CHORD, seen: {} });
      [1, 2, 3, 4, 5].forEach(f => { c.seen[f] = Math.max(c.seen[f] || 0, lv[f - 1] || 0); });
      return;
    }
    // quasi-égaux : le doigt attendu passe aussi s'il a franchi son seuil et bougé à au moins 70 % du plus mobile de la main
    const near = due.map(airFinger).find(f => f && lv[f - 1] >= 1 && lv[f - 1] >= NEAR * Math.max(...lv) && find(f));
    const best = find(tp.f) || (near && find(near));
    if (!best || early(best.t0)) return;
    lastPlay[tp.side] = { t: tp.t, t0: best.t0, calm: false };
    airPlay(best);
    (tp.others || []).forEach(f => { const n = find(f); if (n) airPlay(n); });
  });
  airChords(vis);
  // la partition glisse jusqu'à la note attendue
  const now = performance.now(), dt = Math.min(0.1, (now - airTs) / 1000); airTs = now;
  const step = airStep(vis);
  if (step.length) { const goal = step[0].t0; pos = Math.abs(goal - pos) < 0.004 ? goal : pos + (goal - pos) * Math.min(1, dt * 10); }
  if (!airHud) airPanel();
  const all = song.notes.filter(n => vis.includes(noteHand(n))), next = [...new Set(step.filter(n => !airHit.has(n)).map(n => sideName(noteHand(n)) + ' ' + (airFinger(n) || '?')))];
  setT(airHud, (step.length ? 'Abaissez : ' + next.join(' + ') : 'Morceau terminé · ⏮ pour recommencer') + '\nNotes jouées : ' + all.filter(n => airHit.has(n)).length + ' / ' + all.length + (calMsg ? '\n' + calMsg : '') + (handsEndOn() ? '\n⚠ Relevez les mains : paumes face à la caméra, doigts vers le haut' : ''));
}
let airTs = 0;
// les notes attendues : la première pas encore jouée à partir de la position, et celles qui commencent en même temps (accord)
function airStep(vis) {
  const out = []; let t0 = null;
  for (let i = lowerBoundSec(pos - 0.03); i < song.notes.length; i++) {
    const n = song.notes[i]; if (!vis.includes(noteHand(n))) continue;
    if (t0 === null) { if (airHit.has(n)) continue; t0 = n.t0; } else if (n.t0 > t0 + 0.03) break;
    out.push(n);
  }
  return out;
}
// Un abaissement joue la note ET ses jumelles du même instant et de la même main : la même touche écrite par deux voix,
// ou un même doigt chargé de deux touches. Sinon la partition attendrait une deuxième frappe du même doigt.
function airPlay(n) {
  const f = airFinger(n), group = airStep(visibleHands()).filter(m => m === n || (!airHit.has(m) && noteHand(m) === noteHand(n) && (m.midi === n.midi || (f && airFinger(m) === f))));
  const keys = new Map(); group.forEach(m => { airHit.add(m); const k = keys.get(m.midi); if (!k || m.t1 > k.t1) keys.set(m.midi, m); });   // par touche : la plus longue
  keys.forEach(airSound);
  airOrnament(n);
}
function airSound(m) {
  const dur = Math.min(60, Math.max(0.15, (m.t1 - m.t0) / Math.max(speed, 0.1)));   // toute la durée écrite
  airLit.set(m.midi, { h: noteHand(m), n: m, until: performance.now() + 1000 * dur }); playNote(m, false, dur, true);
}
// Ornement (mordant, trille, petites notes) : des notes très brèves enchaînées. Un seul abaissement, celui de la première,
// joue tout l'ornement jusqu'à sa note d'arrivée, au rythme écrit.
const SHORT = 0.12;
function airOrnament(first) {
  let prev = first; const hits = airHit;
  for (const m of song.notes) {
    if (m.t0 <= prev.t0 + 0.01 || noteHand(m) !== noteHand(first)) continue;
    if (prev.t1 - prev.t0 > SHORT || m.t0 - prev.t0 > SHORT || airHit.has(m)) break;
    airHit.add(m); prev = m;
    setTimeout(() => { if (airHit === hits) airSound(m); }, 1000 * (m.t0 - first.t0) / Math.max(speed, 0.1));   // « hits » change si on recommence
  }
}
function airJump(d) {   // ‹ › : note précédente / suivante
  const vis = visibleHands(), E = eventTimes().filter(t => { for (let i = lowerBoundSec(t - 1e-6); i < song.notes.length && song.notes[i].t0 <= t + 0.03; i++) if (vis.includes(noteHand(song.notes[i]))) return true; return false; });
  if (!E.length) return; let i = 0; while (i < E.length - 1 && E[i] < pos - 0.02) i++;
  seek(E[Math.max(0, Math.min(E.length - 1, i + d))]);
}

// ---------- activation ----------
const script = src => new Promise((ok, ko) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => ko(new Error('Module caméra introuvable')); document.head.appendChild(s); });
const button = () => document.getElementById('bAirPiano');
async function toggle() {
  if (loading) return;
  if (on) return off();
  if (location.protocol === 'file:') { alert('AirPiano utilise la caméra : double-cliquez sur « Lancer AirPiano.command » dans le dossier de l\u2019application.'); return; }
  loading = true;
  try { if (typeof AirHands === 'undefined') await script('airpiano/mediapipe-mains.js?v=51ea2cb6'); } catch (e) { showError(e.message); return; } finally { loading = false; }
  if (song && writeOn) { showError('Quittez d\u2019abord le mode écriture pour jouer en AirPiano.'); return; }
  on = true; if (playing) pause(); stepMode = false; stepAuto = false; stepAnim = null; airReset(); airSong = song;
  saved = { hands: handsMode, look: typeof Tone !== 'undefined' ? Tone.getContext().lookAhead : null };
  if (handsMode === 'off') setHandsMode('plain');   // la main dessinée montre le doigt à abaisser
  try { Tone.getContext().lookAhead = 0.01; } catch (e) {}   // le son suit le doigt
  if (button()) button().classList.add('pressed');
  if (!AirHands.status.running) AirHands.toggle();
}
function off() {
  on = false; if (calRun) calStop();
  if (AirHands.status.running) AirHands.toggle(); else AirHands.togglePanel(false);
  AirHands.inject(null);
  hideHud(); if (calBox) calBox.hidden = true; airReset();
  if (saved) { if (saved.hands === 'off') setHandsMode('off'); if (saved.look !== null) try { Tone.getContext().lookAhead = saved.look; } catch (e) {} }
  if (button()) button().classList.remove('pressed');
}
function drawWanted(W, top, kbH) {
  (airWanted() || []).forEach(n => {
    const blk = isBlack(n.midi), r = blk ? keyRect(n.midi, W) : frontRect(n.midi, W), h = blk ? kbH * 0.62 : kbH, c = noteHand(n) === 'R' ? '#ffc23a' : '#7fd0ff';
    ctx.save(); ctx.lineWidth = 7; ctx.strokeStyle = '#10121f'; ctx.strokeRect(r.x + 3, top + 3, r.w - 6, h - 6); ctx.lineWidth = 4; ctx.strokeStyle = c; ctx.strokeRect(r.x + 3, top + 3, r.w - 6, h - 6); ctx.restore();
  });
}
return {
  toggle, frame: airNotes, drawWanted, jump: airJump, reset: () => { if (on) airReset(); },
  get on() { return airReady(); }, get enabled() { return on; },
  keys: () => { airKeys(); return new Map([...airLit].map(([m, v]) => [m, v.n])); },   // touches enfoncées par les doigts
  keys3d: () => airKeys(),
  wanted: side => { const w = airWanted(); return w && new Set(w.filter(n => noteHand(n) === side).map(airFinger)); },
};
})();
