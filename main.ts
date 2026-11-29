// rubiks-solver-v2 — a from-scratch two-phase 3x3x3 solver for make.fun
// rubiks-cube-solver-01-run-20261129.
//
// Herbert Kociemba's two-phase algorithm, rebuilt here from the algorithm's
// own definitions: cubie coordinates, move tables grown by turning a scratch
// cube, pruning tables grown by breadth-first search, and an iterative
// deepening search that keeps the shortest solution inside a fixed node
// budget. Nothing here is copied from any existing solver: the cube's
// geometry (which cubies a face turn moves, and how it twists them) is
// derived from the cube itself, and the facelet numbering is the
// competition kit's stated convention.
//
// One run answers a whole set of ten cubes: it reads /input/<id>/cube.txt
// (or $MAKEFUN_INPUT_DIR) and writes /output/<id>/solution.txt (or
// $MAKEFUN_OUTPUT_DIR), one space-separated move string per cube, in the
// half-turn metric (U, U2 and U' each count one move).
//
// Determinism: the search is cut off by a node count, never by the clock;
// it reads no clock, no randomness and no environment value that could
// change an answer, so two runs on the same set write identical bytes. The
// ten cubes share one node budget, handed out from what is left, so an easy
// cube's spare budget rolls on to the harder ones.
//
// Runtime: Node 22+, standard library only, no network, no files outside
// the repository, /input, /output and /tmp. All tables are built at start-up
// and held in typed arrays; no lookup file is shipped.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- geometry

const FACE_LETTERS = 'URFDLB';

// Corner slots: 0 URF, 1 UFL, 2 ULB, 3 UBR, 4 DFR, 5 DLF, 6 DBL, 7 DRB.
// Edge slots:   0 UR, 1 UF, 2 UL, 3 UB, 4 DR, 5 DF, 6 DL, 7 DB,
//               8 FR, 9 FL, 10 BL, 11 BR.
//
// A face turn is described by the four corner slots and four edge slots it
// cycles (each cubie moves one step along the cycle, clockwise as seen
// looking straight at the face), plus the orientation each arriving cubie
// gains: `twist` lists [slot, delta] pairs for corners (mod 3), `flip`
// lists the edge slots whose arriving edge is flipped (mod 2). U and D
// turns twist and flip nothing.
const FACE_DEF = [
  // U: URF->UFL->ULB->UBR, UR->UF->UL->UB
  { corners: [0, 1, 2, 3], edges: [0, 1, 2, 3], twist: [], flip: [] },
  // R: URF->UBR->DRB->DFR, UR->BR->DR->FR
  { corners: [0, 3, 7, 4], edges: [0, 11, 4, 8], twist: [[0, 2], [3, 1], [4, 1], [7, 2]], flip: [] },
  // F: UFL->URF->DFR->DLF, UF->FR->DF->FL
  { corners: [1, 0, 4, 5], edges: [1, 8, 5, 9], twist: [[0, 1], [1, 2], [4, 2], [5, 1]], flip: [1, 5, 8, 9] },
  // D: DFR->DRB->DBL->DLF, DF->DR->DB->DL
  { corners: [4, 7, 6, 5], edges: [5, 4, 7, 6], twist: [], flip: [] },
  // L: UFL->DLF->DBL->ULB, UL->FL->DL->BL
  { corners: [1, 5, 6, 2], edges: [2, 9, 6, 10], twist: [[1, 1], [2, 2], [5, 2], [6, 1]], flip: [] },
  // B: UBR->ULB->DBL->DRB, UB->BL->DB->BR
  { corners: [3, 2, 6, 7], edges: [3, 10, 7, 11], twist: [[2, 1], [3, 2], [6, 2], [7, 1]], flip: [3, 7, 10, 11] },
];

// One basic quarter turn, stored as the cubie that moves INTO each slot
// (perm[to]) plus the orientation the arriving cubie gains (ori[to]);
// applying it is next[to] = old[perm[to]], with the orientation added.
function buildQuarterTurn(face) {
  const def = FACE_DEF[face];
  const cp = [0, 1, 2, 3, 4, 5, 6, 7];
  const co = [0, 0, 0, 0, 0, 0, 0, 0];
  const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    cp[def.corners[(i + 1) % 4]] = def.corners[i];
    ep[def.edges[(i + 1) % 4]] = def.edges[i];
  }
  for (const [slot, delta] of def.twist) co[slot] = delta;
  for (const slot of def.flip) eo[slot] = 1;
  return { cp, co, ep, eo };
}
const QUARTER = FACE_DEF.map((_, f) => buildQuarterTurn(f));

// Scratch space so a turn never allocates.
const _cp = new Array(8); const _co = new Array(8);
const _ep = new Array(12); const _eo = new Array(12);

// One basic quarter turn of `face`, applied in place to the four cubie arrays.
function turnQuarter(cp, co, ep, eo, face) {
  const q = QUARTER[face];
  for (let i = 0; i < 8; i++) { _cp[i] = cp[i]; _co[i] = co[i]; }
  for (let i = 0; i < 12; i++) { _ep[i] = ep[i]; _eo[i] = eo[i]; }
  for (let to = 0; to < 8; to++) { cp[to] = _cp[q.cp[to]]; co[to] = (_co[q.cp[to]] + q.co[to]) % 3; }
  for (let to = 0; to < 12; to++) { ep[to] = _ep[q.ep[to]]; eo[to] = (_eo[q.ep[to]] + q.eo[to]) % 2; }
}

// Move m = face * 3 + power: power 0 a quarter turn, 1 a half turn, 2 a
// counter-quarter turn. There are 18 of them; the face of m is (m / 3) | 0.
function applyMove(cp, co, ep, eo, m) {
  const face = (m / 3) | 0;
  const reps = (m % 3) + 1;
  for (let k = 0; k < reps; k++) turnQuarter(cp, co, ep, eo, face);
}
const moveText = (m) => FACE_LETTERS[(m / 3) | 0] + ['', '2', "'"][m % 3];

// Facelet index = 9 * face + row-major cell, faces in U R F D L B order.
// For each corner slot, its three facelets, the first one being the U/D
// facelet; for each edge slot, its two facelets.
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_PIECES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_PIECES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The cubie arrays of a 54-letter facelet string, or null when it names no
// cube a 3x3x3 can be in.
function parseCube(text) {
  const s = text.trim();
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  // The centre of each face names the face.
  for (let f = 0; f < 6; f++) if (s[9 * f + 4] !== FACE_LETTERS[f]) return null;
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  const seenCorners = new Set(); const seenEdges = new Set();
  for (let slot = 0; slot < 8; slot++) {
    const fl = CORNER_FACELETS[slot];
    // Orientation: which of the three facelets carries the U/D colour.
    let ori = 0;
    while (ori < 3 && s[fl[ori]] !== 'U' && s[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const colours = s[fl[ori]] + s[fl[(ori + 1) % 3]] + s[fl[(ori + 2) % 3]];
    const piece = CORNER_PIECES.indexOf(colours);
    if (piece < 0 || seenCorners.has(piece)) return null;
    seenCorners.add(piece);
    cp[slot] = piece; co[slot] = ori;
  }
  for (let slot = 0; slot < 12; slot++) {
    const fl = EDGE_FACELETS[slot];
    let piece = EDGE_PIECES.indexOf(s[fl[0]] + s[fl[1]]);
    let ori = 0;
    if (piece < 0) { piece = EDGE_PIECES.indexOf(s[fl[1]] + s[fl[0]]); ori = 1; }
    if (piece < 0 || seenEdges.has(piece)) return null;
    seenEdges.add(piece);
    ep[slot] = piece; eo[slot] = ori;
  }
  return { cp, co, ep, eo };
}

// ------------------------------------------------------- small combinatorics

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Pascal's triangle up to C(12, 12).
const CHOOSE = Array.from({ length: 13 }, () => new Array(13).fill(0));
for (let n = 0; n <= 12; n++) {
  CHOOSE[n][0] = CHOOSE[n][n] = 1;
  for (let k = 1; k < n; k++) CHOOSE[n][k] = CHOOSE[n - 1][k - 1] + CHOOSE[n - 1][k];
}

// Rank of a sorted k-subset of {0..n-1} in combinadic order: the sum over
// its elements p[i] of C(p[i], i+1).
function subsetRank(pos) {
  let r = 0;
  for (let i = 0; i < pos.length; i++) r += CHOOSE[pos[i]][i + 1];
  return r;
}

// Inverse of subsetRank: the sorted k-subset of {0..n-1} with the given rank.
function subsetUnrank(rank, k, n) {
  const pos = new Array(k);
  let r = rank;
  for (let i = k - 1; i >= 0; i--) {
    const top = i + 1 < k ? pos[i + 1] - 1 : n - 1;
    let c = i;
    while (c + 1 <= top && CHOOSE[c + 1][i + 1] <= r) c++;
    pos[i] = c;
    r -= CHOOSE[c][i + 1];
  }
  return pos;
}

// Lehmer rank of a permutation of 0..k-1 (factorial number system).
function permRank(seq) {
  const k = seq.length;
  const used = new Array(k).fill(false);
  let r = 0;
  for (let i = 0; i < k; i++) {
    let c = 0;
    for (let v = 0; v < seq[i]; v++) if (!used[v]) c++;
    r += c * FACT[k - 1 - i];
    used[seq[i]] = true;
  }
  return r;
}

// Inverse of permRank: the permutation of 0..k-1 with the given rank.
function permUnrank(rank, k) {
  const avail = Array.from({ length: k }, (_, i) => i);
  const seq = new Array(k);
  let r = rank;
  for (let i = 0; i < k; i++) {
    const f = FACT[k - 1 - i];
    const d = (r / f) | 0;
    r -= d * f;
    seq[i] = avail.splice(d, 1)[0];
  }
  return seq;
}

// Inversion parity (0 even, 1 odd) of a permutation array.
function permParity(p) {
  let s = 0;
  for (let i = 1; i < p.length; i++) for (let j = 0; j < i; j++) if (p[j] > p[i]) s++;
  return s % 2;
}

// ---------------------------------------------------------------- coordinates
//
// Phase 1 (reaching the subgroup <U, D, R2, F2, L2, B2>) is tracked by three
// coordinates: corner twist (3^7 = 2187), edge flip (2^11 = 2048) and the
// slice (which four edge slots hold the FR/FL/BL/BR edges, C(12,4) = 495).
// Phase 2 is tracked by the permutation of corners URF..DFR (20160), the
// permutation of edges UR..DF among the eight U/D slots (20160), the order
// of the slice edges inside the slice (24) and the corner parity (2). Every
// coordinate is a plain number; its move table is built by writing the
// coordinate into a scratch cube, turning a face, and reading it back.

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_SLICE = 495;
const N_FRTOBR = 11880; // slice (495) x slice-edge order (24)
const N_CP6 = 20160;
const N_EP6 = 20160;
const N_EP3 = 1320; // C(12,3) x 3! — three edges among twelve slots

function solvedCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// Corner twist as a base-3 number over the first seven corners; the eighth
// corner's twist follows from the twist sum being 0 mod 3.
function twistOf(c) { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i]; return v; }
function setTwist(c, v) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { const o = v % 3; v = (v / 3) | 0; c.co[i] = o; sum += o; }
  c.co[7] = (3 - (sum % 3)) % 3;
}

// Edge flip as a base-2 number over the first eleven edges; the twelfth
// edge's flip follows from the flip sum being 0 mod 2.
function flipOf(c) { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i]; return v; }
function setFlip(c, v) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { const o = v % 2; v = (v / 2) | 0; c.eo[i] = o; sum += o; }
  c.eo[11] = (2 - (sum % 2)) % 2;
}

// Slice edges FR/FL/BL/BR (pieces 8..11): where they sit, and in what order.
function frtobrOf(c) {
  const pos = []; const ord = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) { pos.push(i); ord.push(c.ep[i] - 8); }
  return subsetRank(pos) * 24 + permRank(ord);
}
function setFrtobr(c, v) {
  const pos = subsetUnrank((v / 24) | 0, 4, 12);
  const ord = permUnrank(v % 24, 4);
  const inSlice = new Array(12).fill(false);
  for (let j = 0; j < 4; j++) { c.ep[pos[j]] = 8 + ord[j]; inSlice[pos[j]] = true; }
  let e = 0;
  for (let i = 0; i < 12; i++) if (!inSlice[i]) c.ep[i] = e++;
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
}

// Corners URF..DLF (pieces 0..5): where they sit, and in what order.
function cp6Of(c) {
  const pos = []; const ord = [];
  for (let i = 0; i < 8; i++) if (c.cp[i] <= 5) { pos.push(i); ord.push(c.cp[i]); }
  return subsetRank(pos) * 720 + permRank(ord);
}
function setCp6(c, v) {
  const pos = subsetUnrank((v / 720) | 0, 6, 8);
  const ord = permUnrank(v % 720, 6);
  const used = new Array(8).fill(false);
  for (let j = 0; j < 6; j++) { c.cp[pos[j]] = ord[j]; used[pos[j]] = true; }
  let cc = 6;
  for (let i = 0; i < 8; i++) if (!used[i]) c.cp[i] = cc++;
  for (let i = 0; i < 8; i++) c.co[i] = 0;
}

// Edges UR/UF/UL (pieces 0..2): where they sit, and in what order. `fill`
// says what to put in the other slots: -1 leaves them marked empty (used
// when merging the two three-edge coordinates), anything else fills them
// with the remaining pieces in order.
function epAOf(c) {
  const pos = []; const ord = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] <= 2) { pos.push(i); ord.push(c.ep[i]); }
  return subsetRank(pos) * 6 + permRank(ord);
}
function setEpA(c, v, fill) {
  const pos = subsetUnrank((v / 6) | 0, 3, 12);
  const ord = permUnrank(v % 6, 3);
  const used = new Array(12).fill(false);
  for (let j = 0; j < 3; j++) { c.ep[pos[j]] = ord[j]; used[pos[j]] = true; }
  let e = 3;
  for (let i = 0; i < 12; i++) if (!used[i]) c.ep[i] = fill === -1 ? -1 : e++;
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
}

// Edges UB/DR/DF (pieces 3..5): where they sit, and in what order.
function epBOf(c) {
  const pos = []; const ord = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 3 && c.ep[i] <= 5) { pos.push(i); ord.push(c.ep[i] - 3); }
  return subsetRank(pos) * 6 + permRank(ord);
}
function setEpB(c, v, fill) {
  const pos = subsetUnrank((v / 6) | 0, 3, 12);
  const ord = permUnrank(v % 6, 3);
  const used = new Array(12).fill(false);
  for (let j = 0; j < 3; j++) { c.ep[pos[j]] = 3 + ord[j]; used[pos[j]] = true; }
  const rest = [0, 1, 2, 6, 7, 8, 9, 10, 11];
  let r = 0;
  for (let i = 0; i < 12; i++) if (!used[i]) c.ep[i] = fill === -1 ? -1 : rest[r++];
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
}

// Edges UR..DF (pieces 0..5) among the eight U/D slots; only read on states
// where they all sit there (after phase 1, and inside phase 2).
function ep6Of(c) {
  const pos = []; const ord = [];
  for (let i = 0; i < 8; i++) if (c.ep[i] <= 5) { pos.push(i); ord.push(c.ep[i]); }
  return subsetRank(pos) * 720 + permRank(ord);
}
function setEp6(c, v) {
  const pos = subsetUnrank((v / 720) | 0, 6, 8);
  const ord = permUnrank(v % 720, 6);
  const used = new Array(8).fill(false);
  for (let j = 0; j < 6; j++) { c.ep[pos[j]] = ord[j]; used[pos[j]] = true; }
  let e = 6;
  for (let i = 0; i < 8; i++) if (!used[i]) c.ep[i] = e++;
  for (let i = 8; i < 12; i++) c.ep[i] = i;
  for (let i = 0; i < 12; i++) c.eo[i] = 0;
}

// ---------------------------------------------------------------- move tables

// Phase 2's moves: U U2 U' R2 F2 D D2 D' L2 B2 (the subgroup generators).
const P2_MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IS_P2 = new Uint8Array(18);
for (const m of P2_MOVES) IS_P2[m] = 1;
// A quarter turn is an odd permutation of the corners (it flips the parity);
// a half turn is two swaps (even). So only quarter turns flip parity.
const PARITY_FLIP = Array.from({ length: 18 }, (_, m) => (m % 3 === 1 ? 0 : 1));

// The composed edge permutation of each of the 18 moves (eperm[to] = the slot
// whose edge moves into `to`) and its inverse (invEperm[from] = where it goes).
function edgePermOf(m) {
  const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const face = (m / 3) | 0;
  const reps = (m % 3) + 1;
  for (let k = 0; k < reps; k++) {
    const b = QUARTER[face].ep;
    const old = ep.slice();
    for (let to = 0; to < 12; to++) ep[to] = old[b[to]];
  }
  return ep;
}
const EPERM = Array.from({ length: 18 }, (_, m) => edgePermOf(m));
const INV_EPERM = EPERM.map((ep) => {
  const inv = new Array(12);
  for (let to = 0; to < 12; to++) inv[ep[to]] = to;
  return inv;
});

// A move table over all 18 moves: for each coordinate value, write it into
// a scratch cube, then turn each face through its three powers in turn (the
// fourth turn restores the written state), reading the coordinate back after
// each turn. Each write fully determines the coordinate being read, so the
// leftover permutation of the other arrays cannot leak into the table.
function buildTable18(size, write, read) {
  const table = new Int32Array(size * 18);
  const c = solvedCube();
  for (let i = 0; i < size; i++) {
    write(c, i);
    for (let face = 0; face < 6; face++) {
      for (let k = 0; k < 3; k++) {
        turnQuarter(c.cp, c.co, c.ep, c.eo, face);
        table[i * 18 + face * 3 + k] = read(c);
      }
      turnQuarter(c.cp, c.co, c.ep, c.eo, face);
    }
  }
  return table;
}

// A move table over an arbitrary move list: for each coordinate value, write
// it into a fresh scratch cube, apply each move, and read the coordinate back.
function buildTableMoves(size, write, read, moves) {
  const table = new Int32Array(size * moves.length);
  const c = solvedCube();
  for (let i = 0; i < size; i++) {
    for (let mi = 0; mi < moves.length; mi++) {
      write(c, i);
      applyMove(c.cp, c.co, c.ep, c.eo, moves[mi]);
      table[i * moves.length + mi] = read(c);
    }
  }
  return table;
}
const ALL_MOVES = Array.from({ length: 18 }, (_, m) => m);

// The slice coordinate's own move table, straight from the edge-slot
// permutation: a move carries the four slice-edge slots to four new slots,
// and the new slice is just the rank of that new four-set.
function buildSliceTable() {
  const table = new Int32Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++) {
    const pos = subsetUnrank(s, 4, 12);
    for (let m = 0; m < 18; m++) {
      const inv = INV_EPERM[m];
      const np = pos.map((p) => inv[p]).sort((a, b) => a - b);
      table[s * 18 + m] = subsetRank(np);
    }
  }
  return table;
}

// The within-slice order's move table over phase-2 moves: phase-2 moves keep
// the slice edges inside the slice, so only their order among the four slice
// slots changes.
function buildSliceOrderTable() {
  const table = new Int32Array(24 * 10);
  for (let s = 0; s < 24; s++) {
    const ord = permUnrank(s, 4);
    for (let mi = 0; mi < 10; mi++) {
      const eperm = EPERM[P2_MOVES[mi]];
      const next = [0, 1, 2, 3];
      for (let j = 0; j < 4; j++) next[j] = ord[eperm[8 + j] - 8];
      table[s * 10 + mi] = permRank(next);
    }
  }
  return table;
}

// Merges the two three-edge coordinates into the six-edge one: after phase 1
// the edges UR UF UL sit in U/D slots (so epA < 336) and so do UB DR DF
// (epB < 336); their union is the UR..DF permutation. -1 where the two
// three-sets would claim the same slot, which no real cube does.
function buildMergeTable() {
  const table = new Int32Array(336 * 336).fill(-1);
  const a = solvedCube(); const b = solvedCube();
  for (let x = 0; x < 336; x++) {
    setEpA(a, x, -1);
    for (let y = 0; y < 336; y++) {
      setEpB(b, y, -1);
      const ep = new Array(12).fill(-1);
      let ok = true;
      for (let i = 0; i < 12; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) { ok = false; break; }
          ep[i] = a.ep[i];
        } else if (b.ep[i] !== -1) ep[i] = b.ep[i];
      }
      if (ok) {
        // Fill the slots no 0..5 edge claims: the other U/D edges (6, 7) in
        // the U/D slots, the slice edges (8..11) in the slice slots, so the
        // merged array is a whole edge permutation before it is read.
        let e = 6;
        for (let i = 0; i < 8; i++) if (ep[i] === -1) ep[i] = e++;
        for (let i = 8; i < 12; i++) if (ep[i] === -1) ep[i] = i;
        table[x * 336 + y] = ep6Of({ ep });
      }
    }
  }
  return table;
}

// --------------------------------------------------------------- pruning tables

// Breadth-first distances from the solved coordinate over the given moves;
// 255 means unreached (a coordinate combination no real cube has). `start`
// is the solved coordinate's index: 0 for most tables, but the solved slice
// is the last four-set (the slice edges in their own slots), so the phase-1
// tables start at the slice-solved index, not at 0.
function bfsDistances(size, start, step, moveCount) {
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0; let tail = 0;
  dist[start] = 0; queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur];
    for (let k = 0; k < moveCount; k++) {
      const nxt = step(cur, k);
      if (dist[nxt] === 255) { dist[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return dist;
}

const T = {};
function initTables() {
  if (T.ready) return;
  T.twist = buildTable18(N_TWIST, setTwist, twistOf);
  T.flip = buildTable18(N_FLIP, setFlip, flipOf);
  T.frtobr = buildTable18(N_FRTOBR, setFrtobr, frtobrOf);
  T.cp6 = buildTable18(N_CP6, setCp6, cp6Of);
  T.epA = buildTable18(N_EP3, (c, v) => setEpA(c, v, 0), epAOf);
  T.epB = buildTable18(N_EP3, (c, v) => setEpB(c, v, 0), epBOf);
  T.ep6 = buildTableMoves(N_EP6, setEp6, ep6Of, P2_MOVES);
  T.slice = buildSliceTable();
  T.sw = buildSliceOrderTable();
  T.merge = buildMergeTable();
  // Phase 1: (slice, twist) and (slice, flip) distances over all 18 moves,
  // measured from the solved slice (the slice edges in their own slots).
  const sliceSolved = subsetRank([8, 9, 10, 11]);
  T.sliceTwist = bfsDistances(N_SLICE * N_TWIST, sliceSolved * N_TWIST, (cur, m) => {
    const twist = cur % N_TWIST; const slice = (cur / N_TWIST) | 0;
    return T.slice[slice * 18 + m] * N_TWIST + T.twist[twist * 18 + m];
  }, 18);
  T.sliceFlip = bfsDistances(N_SLICE * N_FLIP, sliceSolved * N_FLIP, (cur, m) => {
    const flip = cur % N_FLIP; const slice = (cur / N_FLIP) | 0;
    return T.slice[slice * 18 + m] * N_FLIP + T.flip[flip * 18 + m];
  }, 18);
  // Phase 2: (corner-perm, slice-order, parity) and (edge-perm, slice-order,
  // parity) distances over the 10 phase-2 moves, from the solved state.
  T.prunC = bfsDistances(N_CP6 * 24 * 2, 0, (cur, mi) => {
    const parity = cur % 2; const sw = ((cur / 2) | 0) % 24; const cp6 = ((cur / 48) | 0);
    const m = P2_MOVES[mi];
    return (T.cp6[cp6 * 18 + m] * 24 + T.sw[sw * 10 + mi]) * 2 + (parity ^ PARITY_FLIP[m]);
  }, 10);
  T.prunE = bfsDistances(N_EP6 * 24 * 2, 0, (cur, mi) => {
    const parity = cur % 2; const sw = ((cur / 2) | 0) % 24; const ep6 = ((cur / 48) | 0);
    const m = P2_MOVES[mi];
    return (T.ep6[ep6 * 10 + mi] * 24 + T.sw[sw * 10 + mi]) * 2 + (parity ^ PARITY_FLIP[m]);
  }, 10);
  T.ready = true;
}

// ------------------------------------------------------------------- the search

// Moves allowed after a move of face `last` (6 = none yet): never the same
// face twice running, and opposite faces only in the order U before D, R
// before L, F before B (the two orders reach the same cube, so one is cut).
function movesAfter(last, moves) {
  const out = [];
  for (const m of moves) {
    const face = (m / 3) | 0;
    if (last !== 6 && (face === last || (last >= 3 && face === last - 3))) continue;
    out.push(m);
  }
  return out;
}
const NEXT1 = Array.from({ length: 7 }, (_, last) => movesAfter(last, ALL_MOVES));
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  movesAfter(last, P2_MOVES).map((m) => P2_MOVES.indexOf(m)));

// Deepest phase-1 prefix the search enumerates. Every cube reaches the
// subgroup within 12 phase-1 moves, but a near-optimal total sometimes needs
// a longer prefix; the cap is set high (20) so the node budget below, not
// the depth, is what stops the search.
const D1_MAX = 20;

// Solves one cube: phase 1 by iterative deepening to the subgroup, then for
// each phase-1 solution an optimal phase-2 search inside the moves left,
// keeping the shortest total. `firstOnly` stops at the first solution found
// (the rescue pass). The search counts nodes against `nodeBudget` and never
// the clock.
function solveOne(cube, nodeBudget, firstOnly) {
  const flip0 = flipOf(cube);
  const twist0 = twistOf(cube);
  const frtobr0 = frtobrOf(cube);
  const cp60 = cp6Of(cube);
  const epA0 = epAOf(cube);
  const epB0 = epBOf(cube);
  const parity0 = permParity(cube.cp);

  // Local aliases for the tables the search reads on every node.
  const flipT = T.flip; const twistT = T.twist; const frtobrT = T.frtobr;
  const cp6T = T.cp6; const epAT = T.epA; const epBT = T.epB; const ep6T = T.ep6;
  const swT = T.sw; const mergeT = T.merge;
  const sliceFlipT = T.sliceFlip; const sliceTwistT = T.sliceTwist;
  const prunCT = T.prunC; const prunET = T.prunE;

  const path = new Int8Array(40);
  let best = null;
  let bestLen = 23; // only solutions of at most 22 moves count as found
  let spent = 0;
  let stop = false;

  // Lower bound on the moves still needed in phase 1, from the two tables.
  const d1 = (flip, twist, frtobr) => {
    const slice = (frtobr / 24) | 0;
    const a = sliceFlipT[slice * N_FLIP + flip];
    const b = sliceTwistT[slice * N_TWIST + twist];
    return a > b ? a : b;
  };
  // Lower bound on the moves still needed in phase 2, from the two tables.
  const d2 = (cp6, ep6, sw, parity) => {
    const a = prunCT[(cp6 * 24 + sw) * 2 + parity];
    const b = prunET[(ep6 * 24 + sw) * 2 + parity];
    return a > b ? a : b;
  };

  function phase2(depth, togo, cp6, ep6, sw, parity, last) {
    if (++spent > nodeBudget) { stop = true; return false; }
    if (togo === 0) return d2(cp6, ep6, sw, parity) === 0;
    if (d2(cp6, ep6, sw, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const mi = next[k];
      const m = P2_MOVES[mi];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, cp6T[cp6 * 18 + m], ep6T[ep6 * 10 + mi],
        swT[sw * 10 + mi], parity ^ PARITY_FLIP[m], (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function tryPhase2(d1len, frtobr, cp6, epA, epB, parity) {
    const ep6 = mergeT[epA * 336 + epB];
    if (ep6 < 0) return;
    const sw = frtobr % 24;
    const d2min = d2(cp6, ep6, sw, parity);
    for (let d2len = d2min; d1len + d2len < bestLen; d2len++) {
      if (phase2(d1len, d2len, cp6, ep6, sw, parity, 6)) {
        best = Array.from(path.subarray(0, d1len + d2len));
        bestLen = d1len + d2len;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, frtobr, cp6, epA, epB, parity, last) {
    if (++spent > nodeBudget) { stop = true; return; }
    if (togo === 0) {
      // A phase-1 prefix ending in a subgroup move is skipped: the same
      // total solution is found from the shorter prefix, with that move as
      // the first phase-2 move.
      if (d1(flip, twist, frtobr) === 0 && (depth === 0 || !IS_P2[path[depth - 1]])) {
        tryPhase2(depth, frtobr, cp6, epA, epB, parity);
        if (firstOnly && best !== null) stop = true;
      }
      return;
    }
    if (d1(flip, twist, frtobr) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, flipT[flip * 18 + m], twistT[twist * 18 + m],
        frtobrT[frtobr * 18 + m], cp6T[cp6 * 18 + m], epAT[epA * 18 + m],
        epBT[epB * 18 + m], parity ^ PARITY_FLIP[m], (m / 3) | 0);
      if (stop) return;
    }
  }

  // Phase-1 prefixes are enumerated by increasing depth; a longer prefix can
  // still pay off when it leaves a much shorter phase 2, so d1 runs to D1_MAX.
  for (let d1len = 0; d1len <= D1_MAX && d1len < bestLen && !stop; d1len++) {
    phase1(0, d1len, flip0, twist0, frtobr0, cp60, epA0, epB0, parity0, 6);
  }
  return { moves: best, nodes: spent };
}

// ----------------------------------------------------------------------- driver

// Whole-set node budget, shared by the ten cubes: each cube is handed what
// is left divided by the cubes still to come, so an easy cube's spare budget
// rolls on to the harder ones. Tuned on the practice set (see README): 350M
// nodes runs the whole set in ~45 s on this VM's shared CPU and scores
// 666,433; that is inside the 60 s wall but not by a wide margin, so the
// budget is set where the timeout risk stops being worth the few thousand
// points a larger budget would add.
const TOTAL_NODES = 350_000_000;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
const ids = readdirSync(I).sort();
let remaining = TOTAL_NODES;
for (let k = 0; k < ids.length; k++) {
  const id = ids[k];
  const cube = parseCube(readFileSync(join(I, id, 'cube.txt'), 'utf8'));
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  const share = Math.floor(remaining / (ids.length - k));
  const found = solveOne(cube, share, false);
  remaining -= found.nodes;
  let moves = found.moves;
  if (moves === null) {
    // Rescue pass: a short first-solution search on a fresh small budget, so
    // no instance is ever left unanswered for want of nodes.
    const rescue = solveOne(cube, 2_000_000, true);
    moves = rescue.moves;
    remaining -= rescue.nodes;
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), (moves ?? []).map(moveText).join(' ') + '\n');
}
