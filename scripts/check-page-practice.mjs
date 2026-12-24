import assert from 'node:assert/strict';
import { advance, startRound } from '../src/pagePractice.ts';

// Try every possible set of missed cards for a short page.
for (let mask = 0; mask < 32; mask++) {
  const cards = Object.freeze([1, 2, 3, 4, 5]);
  const missed = cards.filter((_, i) => mask & (1 << i));
  let round = startRound(cards);
  for (const card of cards) {
    assert.equal(round.cards[round.index], card);
    assert.equal(round.revealed, false);
    assert.equal(advance(round, 'know'), round);
    assert.equal(advance(round, 'miss'), round);
    round = advance(advance(round, 'show'), missed.includes(card) ? 'miss' : 'know');
  }
  assert.deepEqual(round.missed, missed);
  const retry = advance(round, 'retry');
  if (!missed.length) assert.equal(retry, round);
  else assert.deepEqual(retry, startRound(missed));
}
console.log('ok   retry only missed cards, after revealing the answer');
