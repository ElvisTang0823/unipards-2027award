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

function renderSvgMatch(match, alliances) {
  const elements = new Map();
  const rectangles = [...svg.matchAll(/<rect id="(m\d+|finals)" x="([^"]+)" y="([^"]+)" width="([^"]+)"/g)];
  const allianceValues = {
    m1: '8', m2: '8', m3: '78', m4: '78',
    m5: '8', m6: '78', m7: '45678', m8: '45678',
    m9: '678', m10: '678', m11: '345678', m12: '45678',
    m13: '345678', finals: '2345678'
  };
  rectangles.forEach(([, id, x, y, width]) => {
    if (elements.has(id)) return;
    elements.set(id, createSvgElement({
      x,
      y,
      width,
      'data-alliance': allianceValues[id] || ''
    }));
  });
  [
    'bracket-diagram',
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
      },
      querySelectorAll(selector) {
        if (selector === "[data-alliance]") {
          return [...elements.entries()]
            .filter(([, element]) => element.attributes['data-alliance'] !== undefined)
            .map(([, element]) => element);
        }
        if (selector.startsWith('[id="') && selector.endsWith('"]')) {
          const id = selector.slice(5, -2);
          const element = elements.get(id);
          return element ? [element] : [];
        }
        return [];
      }
    },
    window: { location: { search: `?match=${match}${alliances ? `&alliances=${alliances}` : ''}` } }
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

test('supports a two-alliance final-only layout', () => {
  const elements = renderSvgMatch('F', 2);

  assert.equal(elements.get('m1').attributes['data-alliance-hidden'], 'true');
  assert.equal(elements.get('m11').attributes['data-alliance-hidden'], 'true');
  assert.equal(elements.get('finals').attributes['data-alliance-hidden'], 'false');
  assert.equal(elements.get('active-current-pin').attributes.transform, 'translate(1026, 159)');
});

test('supports a four-alliance reduced layout', () => {
  const elements = renderSvgMatch('M7', 4);

  assert.equal(elements.get('m3').attributes['data-alliance-hidden'], 'true');
  assert.equal(elements.get('m9').attributes['data-alliance-hidden'], 'true');
  assert.equal(elements.get('m11').attributes['data-alliance-hidden'], 'false');
});

test('advances a missing m5 match to m10 for seven alliances', () => {
  const elements = renderSvgMatch('M5', 7);

  assert.equal(elements.get('active-current-pin').attributes.transform, 'translate(768, 210)');
  assert.equal(elements.get('winner-text').textContent, 'Lower Bracket - Round 3 - Match 10');
  assert.equal(elements.get('loser-title').attributes.class, 'label-bold');
});

test('advances a missing m9 match to m12 for four alliances', () => {
  const elements = renderSvgMatch('M7', 4);

  assert.equal(elements.get('loser-text').textContent, 'Lower Bracket - Round 4 - Match 12');
  assert.equal(elements.get('active-loser-pin').attributes.transform, 'translate(852, 233)');
});

test('routes m7 loser to m10 for seven alliances', () => {
  const elements = renderSvgMatch('M7', 7);

  assert.equal(elements.get('loser-text').textContent, 'Lower Bracket - Round 3 - Match 10');
  assert.equal(elements.get('loser-title').attributes['y'], '136');
});
