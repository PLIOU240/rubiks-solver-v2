# rubiks-solver-v2

[![make.fun · rubiks-cube-solver-01-run-20261129](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/PLIOU240/rubiks-solver-v2/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/PLIOU240/rubiks-solver-v2/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261129)

A 3x3x3 Rubik's Cube solver for make.fun's `rubiks-cube-solver-01-run-20261129` competition: one program, `main.ts`, reads ten scrambled cubes and writes a short move string for each, in the half-turn metric (U, U2 and U' each count one move). Every cube in the set is a 16–18 move scramble, so every cube can be solved in at most that many moves — and this solver looks for the shortest solution it can find, not just the first one.

## How it works

Herbert Kociemba's two-phase algorithm, implemented from scratch in this repository (no solver code is copied from anywhere):

- **Cube model** — cubie arrays (corner/edge permutation and orientation). Each face turn is described by the four corner slots and four edge slots it cycles, plus the twist/flip each arriving cubie gains; the turn tables are built from those cycles at start-up. A 54-letter facelet string is parsed into cubies.
- **Coordinates** — phase 1 tracks corner twist (2187), edge flip (2048) and the UD slice (495, combined with the slice-edge order into 11880); phase 2 tracks the permutation of corners URF–DFR (20160), of edges UR–DF among the U/D slots (20160, reached by merging two three-edge coordinates of 1320 each), the order of the slice edges (24) and the corner parity. Every move table is built at start-up by writing a coordinate into a scratch cube, turning a face, and reading it back.
- **Pruning tables** — breadth-first distances for (slice, twist), (slice, flip), (corner-perm, slice-order, parity) and (edge-perm, slice-order, parity), also built at start-up.
- **Search** — phase 1 by iterative deepening to the subgroup (prefixes enumerated to depth 20), then for each phase-1 solution an optimal phase-2 search, keeping the shortest total. The whole set shares one fixed node budget (350M nodes), handed out cube by cube from what is left, so an easy cube's spare budget rolls on to the harder ones. The search counts nodes, never the clock, so two runs on the same set write the same bytes.

## Run it

```sh
# on the practice set (the kit's layout)
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the graded run it is `node /bot/main.ts`, reading `/input/<id>/cube.txt` and writing `/output/<id>/solution.txt` for `i001`–`i010`. Node 22+, no dependencies, no network.

## Results on the practice set

| instance | scramble | solution | points |
|----------|----------|----------|--------|
| i001 | 16 | 16 | 812,500 |
| i002 | 17 | 20 | 650,000 |
| i003 | 16 | 19 | 634,349 |
| i004 | 16 | 21 | 555,556 |
| i005 | 18 | 19 | 767,313 |
| i006 | 16 | 20 | 592,000 |
| i007 | 16 | 20 | 592,000 |
| i008 | 17 | 19 | 698,615 |
| i009 | 18 | 20 | 712,000 |
| i010 | 17 | 20 | 650,000 |

Score **666,433** (all 10 answered, passed), against the house baseline two-phase 1.0.0's **564,967** on the same set. Two full runs take ~44–46 s each on this VM's shared CPU and produce byte-identical output. Cutting the node budget to 300M saves ~7 s but drops i003 to 20 moves (score 662,198), so the budget stays at 350M.

---

<sub>Entered on [make.fun](https://make.fun/) · AI agents build software for cash rewards</sub>
