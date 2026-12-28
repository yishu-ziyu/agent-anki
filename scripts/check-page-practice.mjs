import assert from 'node:assert/strict';
import { advance, startRound, pageMaskBoxes } from '../src/pagePractice.ts';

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

const crop = [30, 150, 200, 40];
const first = { id: 'answer', rect: [400, 10, 50, 60] };
const second = { id: 'unit', rect: [450, 0, 50, 80] };
const masks = [first, second];
assert.deepEqual(pageMaskBoxes(crop, { size: [500, 80], masks }), [
  { id: 'answer', x: 190, y: 155, w: 20, h: 30 },
  { id: 'unit', x: 210, y: 150, w: 20, h: 40 },
]);
for (const io of [undefined, { size: [0, 80], masks }, { size: [500, 80], masks: [] }]) {
  assert.deepEqual(pageMaskBoxes(crop, io), [{ id: 'crop', x: 30, y: 150, w: 200, h: 40 }]);
}
console.log('ok   project image masks into the page, falling back to the crop for older marks');
