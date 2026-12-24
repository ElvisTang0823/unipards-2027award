const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const svg = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'assets', 'intro-bracket.svg'),
  'utf8'
);
const svgScript = svg.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

function createSvgElement(attributes = {}) {
  return {
    attributes: { ...attributes },
    textContent: '',
    getAttribute(name) {
      return this.attributes[name];
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
  };
}

function renderSvgMatch(match) {
  const elements = new Map();
  const rectangles = [...svg.matchAll(/<rect id="(m\d+|finals)" x="([^"]+)" y="([^"]+)" width="([^"]+)"/g)];
  rectangles.forEach(([, id, x, y, width]) => {
    elements.set(id, createSvgElement({ x, y, width }));
  });
  [
    'winner-text',
    'loser-title',
    'loser-text',
    'loser-legend-pin',
    'active-current-pin',
    'active-winner-pin',
    'active-loser-pin'
  ].forEach((id) => elements.set(id, createSvgElement()));

  vm.runInNewContext(svgScript, {
    URLSearchParams,
    document: {
      getElementById(id) {
        return elements.get(id);
      }
    },
    window: { location: { search: `?match=${match}` } }
  });
  return elements;
}

test('positions all playoff bracket pins for a match group', () => {
  const elements = renderSvgMatch('M7');

  assert.equal(elements.get('active-current-pin').attributes.transform, 'translate(684, 44)');
  assert.equal(elements.get('active-winner-pin').attributes.transform, 'translate(852, 91)');
  assert.equal(elements.get('active-loser-pin').attributes.transform, 'translate(768, 256)');
  assert.equal(elements.get('winner-text').textContent, 'Upper Bracket - Round 4 - Match 11');
  assert.equal(elements.get('loser-text').textContent, 'Lower Bracket - Round 3 - Match 9');
});

test('maps the final playoff match group to the final node', () => {
  const elements = renderSvgMatch('F');

  assert.equal(elements.get('active-current-pin').attributes.transform, 'translate(1026, 159)');
  assert.equal(elements.get('active-winner-pin').attributes.display, 'none');
  assert.equal(elements.get('active-loser-pin').attributes.display, 'none');
  assert.equal(elements.get('winner-text').textContent, 'Event Winner');
});

test('keeps the m1 pin anchored at the original match node', () => {
  const elements = renderSvgMatch('M1');

  assert.equal(elements.get('active-current-pin').attributes.transform, 'translate(588, 22)');
});
