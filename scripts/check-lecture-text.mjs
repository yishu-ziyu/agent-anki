import assert from 'node:assert/strict';
import { findQuote, pictureBox, readPage, spanAt, spanText } from '../src/lectureText.ts';

/** Lay out rows of [text, x, y, size]; a character is as wide as its size (Chinese) or half of it. */
const run = ([str, x, y, size = 10]) => ({
  str,
  width: Array.from(str).reduce((w, c) => w + (/[\u3000-\u9fff]/.test(c) ? size : size / 2), 0),
  transform: [size, 0, 0, size, x, y],
});
const read = (...rows) => readPage(rows.map(run));
const texts = (page) => page.spans.map((s) => spanText(page.glyphs, s));
const pictures = (page) => page.spans.map((s) => pictureBox(page, s) !== null);

const checks = {
  'one tap is one sentence, also across lines'() {
    const page = read(['需求定理成立。价格上升使需求', 0, 20], ['量减少。', 0, 34]);
    assert.deepEqual(texts(page), ['需求定理成立。', '价格上升使需求量减少。']);
  },
  'abbreviations do not end a sentence'() {
    const page = read(['This is shown in Fig. 3 by Smith et al. for all cases. Then we stop.', 0, 20]);
    assert.deepEqual(texts(page), ['This is shown in Fig. 3 by Smith et al. for all cases.', 'Then we stop.']);
  },
  'three spaced dots do not end a sentence'() {
    const page = read(['The features U . . . V are given here.', 0, 20]);
    assert.equal(texts(page).length, 1);
  },
  'a line-end hyphen goes unless the page uses it'() {
    const split = read(['We study the hard optimiza-', 0, 20], ['tion problem of this chapter.', 0, 34]);
    assert.deepEqual(texts(split), ['We study the hard optimization problem of this chapter.']);
    const kept = read(['A cost-effectively run plan is a cost-', 0, 20], ['effectively run plan.', 0, 34]);
    assert.deepEqual(texts(kept), ['A cost-effectively run plan is a cost-effectively run plan.']);
  },
  'a small index keeps the sentence as text'() {
    const page = read(['Let the files be denoted by I', 0, 20], ['1', 145, 22, 7], [' in this order.', 149, 20]);
    assert.deepEqual(texts(page), ['Let the files be denoted by I₁ in this order.']);
    assert.deepEqual(pictures(page), [false]);
  },
  'a stacked fraction makes the sentence a picture'() {
    const page = read(['价格等于', 0, 20], ['1', 42, 15, 7], ['3', 42, 25, 7], ['的收入。', 48, 20]);
    assert.equal(page.spans.length, 1);
    assert.deepEqual(pictures(page), [true]);
  },
  'a bullet stands for its text'() {
    const page = read(['•', 0, 20], ['供给弹性较小', 12, 20]);
    assert.deepEqual(texts(page), ['供给弹性较小']);
    assert.equal(spanAt(page, 0), page.spans[0]);
  },
  'a saved quote is found again, with or without small digits'() {
    const page = read(['Let the files be denoted by I', 0, 20], ['1', 145, 22, 7], [' in this order.', 149, 20]);
    assert.deepEqual(findQuote(page.glyphs, 'denoted by I1 in'), findQuote(page.glyphs, 'denoted by I₁ in'));
    assert.ok(findQuote(page.glyphs, 'denoted by I1 in'));
  },
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  try {
    check();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}\n${error.message}`);
  }
}
process.exitCode = failed ? 1 : 0;
