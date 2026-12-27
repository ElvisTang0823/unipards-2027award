const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const audienceBracketScript = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'audience-bracket.js'),
  'utf8'
);

function createElement() {
  const classes = new Set();
  return {
    children: [],
    classList: {
      add(name) {
        classes.add(name);
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, active) {
        if (active) classes.add(name);
        else classes.delete(name);
      }
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children.flatMap((child) => child.isFragment ? child.children : [child]);
    },
    setAttribute() {}
  };
}

function createAudienceBracketHarness() {
  const elements = new Map([
    ['bracketImage', createElement()],
    ['bracketStatus', createElement()],
    ['bracketSlide', createElement()],
    ['alliancesSlide', createElement()],
    ['allianceList', createElement()]
  ]);
  elements.get('bracketSlide').classList.add('is-active');
  const intervals = [];
  const timeouts = [];
  const fetchCalls = [];
  const context = {
    document: {
      getElementById(id) {
        return elements.get(id);
      },
      createElement,
      createDocumentFragment() {
        return {...createElement(), isFragment: true};
      }
    },
    window: {
      setInterval(callback, delay) {
        intervals.push({callback, delay});
      },
      setTimeout(callback, delay) {
        timeouts.push({callback, delay});
      }
    },
    fetch(url, options) {
      fetchCalls.push({url, options});
      return Promise.resolve({
        ok: true,
        status: 200,
        json() {
          return Promise.resolve([{Id: 1, TeamIds: [4400, 8044]}]);
        }
      });
    },
    console
  };
  vm.runInNewContext(audienceBracketScript, context);
  return {context, elements, intervals, timeouts, fetchCalls};
}

test('audience bracket cycles to alliances and refreshes the current SVG', async () => {
  const {context, elements, intervals, timeouts, fetchCalls} = createAudienceBracketHarness();

  assert.equal(intervals[0].delay, 10000);
  assert.equal(timeouts[0].delay, 15000);
  assert.match(elements.get('bracketImage').src, /^\/api\/bracket\/svg\?activeMatch=current&refresh=/);
  assert.equal(fetchCalls.length, 1);

  timeouts[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.get('bracketSlide').classList.contains('is-active'), false);
  assert.equal(elements.get('alliancesSlide').classList.contains('is-active'), true);
  assert.equal(timeouts[1].delay, 10000);
  assert.equal(fetchCalls[0].url, '/api/alliances');
  assert.equal(fetchCalls.length, 1);
  assert.equal(elements.get('allianceList').children[0].children[0].textContent, 'Alliance 1');
  assert.equal(elements.get('allianceList').children[0].children[1].children.length, 2);

  const previousImageUrl = elements.get('bracketImage').src;
  context.window.audienceBracketDisplay.refresh();
  assert.notEqual(elements.get('bracketImage').src, previousImageUrl);
});
