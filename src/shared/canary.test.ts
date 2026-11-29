import { expect, it } from 'vitest';
import { CANARY_PROBES } from './canary';

function divisible(): number {
  const upperBound = 1000;
  return Array.from({ length: upperBound - 1 }, (_, index) => index + 1)
    .filter((value) => (value % 3 === 0 || value % 5 === 0) && value % 15 !== 0).length;
}

function dominoTilings(): number {
  const rows = 3;
  const columns = 12;
  const requiredVertical = 6;
  const cellCount = rows * columns;
  const bit = (cell: number) => 1n << BigInt(cell);
  const cellBit = (row: number, column: number) => bit((row - 1) * columns + column - 1);
  const fixedDominoes = [[1, 2, 5], [2, 3, 10]] as const;
  const fixedCells = fixedDominoes.reduce((occupied, [topRow, bottomRow, column]) =>
    occupied | cellBit(topRow, column) | cellBit(bottomRow, column), 0n);
  function count(occupied: bigint, verticalUsed: number): number {
    if (verticalUsed > requiredVertical) return 0;
    let first = 0;
    while (first < cellCount && (occupied & bit(first)) !== 0n) first++;
    if (first === cellCount) return Number(verticalUsed === requiredVertical);
    const filled = occupied | bit(first);
    let ways = 0;
    if (first % columns < columns - 1 && (filled & bit(first + 1)) === 0n) {
      ways += count(filled | bit(first + 1), verticalUsed);
    }
    if (first + columns < cellCount && (filled & bit(first + columns)) === 0n) {
      ways += count(filled | bit(first + columns), verticalUsed + 1);
    }
    return ways;
  }
  return count(fixedCells, fixedDominoes.length);
}

function modularPower(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let product = 1n;
  while (exponent > 0n) {
    if (exponent % 2n === 1n) product = product * base % modulus;
    base = base * base % modulus;
    exponent /= 2n;
  }
  return product;
}

function powerTowers(): string {
  const primes = [47n, 53n] as const;
  // Euler's theorem permits reducing the exponent because 11 is coprime to 47 × 53.
  const totient = (primes[0] - 1n) * (primes[1] - 1n);
  const exponent = modularPower(13n, 17n ** 19n, totient) + modularPower(17n, 13n ** 19n, totient);
  return String(modularPower(11n, exponent, primes[0] * primes[1]));
}

function stateReset(): number {
  const transitions = [[5, 3, 2, 1, 4, 0], [0, 5, 4, 2, 3, 4]];
  const startingStates = transitions[0]!.map((_, state) => state);
  const queue = [{ states: startingStates, length: 0 }];
  const visited = new Set([startingStates.join(',')]);
  for (const { states, length } of queue) {
    if (states.length === 1) return length;
    for (const transition of transitions) {
      const next = [...new Set(states.map((state) => transition[state]!))].sort((a, b) => a - b);
      const key = next.join(',');
      if (visited.has(key)) continue;
      visited.add(key);
      queue.push({ states: next, length: length + 1 });
    }
  }
  throw new Error('No reset sequence');
}

function shortestRedWalk(): number {
  const requiredRedEdges = 3;
  const edges = [
    ['S', 'A', 2, 'B'], ['S', 'B', 1, 'R'],
    ['A', 'B', 1, 'B'], ['A', 'C', 4, 'R'],
    ['B', 'A', 2, 'R'], ['B', 'C', 3, 'B'], ['B', 'D', 6, 'R'],
    ['C', 'A', 1, 'B'], ['C', 'D', 2, 'R'], ['C', 'T', 2, 'B'],
    ['D', 'B', 1, 'B'], ['D', 'T', 1, 'B'],
  ] as const;
  const pending = [{ vertex: 'S', cost: 0, redEdges: 0, lastWasRed: false }];
  const settled = new Set<string>();
  while (pending.length) {
    pending.sort((left, right) => right.cost - left.cost);
    const { vertex, cost, redEdges, lastWasRed } = pending.pop()!;
    if (vertex === 'T' && redEdges === requiredRedEdges) return cost;
    const key = `${vertex}/${redEdges}/${lastWasRed}`;
    if (settled.has(key)) continue;
    settled.add(key);
    for (const [from, to, weight, colour] of edges) {
      const isRed = colour === 'R';
      if (from !== vertex || (isRed && (lastWasRed || redEdges === requiredRedEdges))) continue;
      pending.push({ vertex: to, cost: cost + weight, redEdges: redEdges + Number(isRed), lastWasRed: isRed });
    }
  }
  throw new Error('No qualifying walk');
}

function subtractionGame(): number {
  const initialStones = 17;
  const moves = [1, 3, 4, 7];
  const canWin = new Map<string, boolean>();
  function winningMoves(stones: number, last: number, previous: number): number[] {
    return moves.filter((move) => {
      if (move > stones || move === last || move === previous) return false;
      const remaining = stones - move;
      const key = `${remaining}/${move}/${last}`;
      if (!canWin.has(key)) canWin.set(key, winningMoves(remaining, move, last).length > 0);
      return !canWin.get(key);
    });
  }
  const openingMoves = winningMoves(initialStones, 0, 0);
  expect(openingMoves).toHaveLength(1);
  return openingMoves[0]!;
}

function permutations(digits: string): string[] {
  if (!digits.length) return [''];
  return Array.from(digits).flatMap((digit, index) =>
    permutations(digits.slice(0, index) + digits.slice(index + 1)).map((tail) => digit + tail));
}

function codePairs(): string {
  const clues = [['2451637', 1, 0], ['3514627', 0, 2], ['2465731', 0, 3], ['3647251', 1, 0]] as const;
  const matchingCodes = permutations('1234567').filter((code) => {
    if (Number(code[0]) % 2 !== 0) return false;
    return clues.every(([guess, positions, pairs]) => {
      const matchingPositions = Array.from(guess).filter((digit, index) => digit === code[index]);
      const matchingPairs = Array.from(guess.slice(0, -1)).filter((_, index) => code.includes(guess.slice(index, index + 2)));
      return matchingPositions.length === positions && matchingPairs.length === pairs;
    });
  });
  expect(matchingCodes).toHaveLength(1);
  return matchingCodes[0]!;
}

function triplePartitions(): number {
  const largestInteger = 12;
  const allowedSums = [19, 20];
  function count(remaining: number[]): number {
    if (!remaining.length) return 1;
    // Choosing the triple containing the smallest remaining integer counts each partition once.
    const [first, ...rest] = remaining;
    let ways = 0;
    for (const [i, second] of rest.entries()) {
      for (let j = i + 1; j < rest.length; j++) {
        if (!allowedSums.includes(first! + second + rest[j]!)) continue;
        ways += count(rest.filter((_, index) => index !== i && index !== j));
      }
    }
    return ways;
  }
  return count(Array.from({ length: largestInteger }, (_, index) => index + 1));
}

const solvers: Record<string, () => string | number> = {
  divisible,
  'domino-tilings': dominoTilings,
  'power-towers': powerTowers,
  'state-reset': stateReset,
  'red-walk': shortestRedWalk,
  'subtraction-game': subtractionGame,
  'code-pairs': codePairs,
  'triple-partitions': triplePartitions,
};

it('has one ground-truth solver for each distinct probe ID', () => {
  expect(CANARY_PROBES.map(({ id }) => id).sort()).toEqual(Object.keys(solvers).sort());
});

it.each(CANARY_PROBES)('verifies the ground-truth answer for $id', ({ id, answer }) => {
  expect(answer).toBe(String(solvers[id]!()));
});
