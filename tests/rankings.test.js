const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rankingsScript = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'rankings.js'),
  'utf8'
);

function createElement() {
  return {
    children: [],
    dataset: {},
    style: {},
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    getBoundingClientRect() {
      return {height: 0};
    }
  };
}

function createRankingsHarness() {
  const elements = new Map([
    ['.rankings-container', {...createElement(), clientHeight: 1000}],
    ['.rankings-scroller', createElement()],
    ['[data-rankings-table="1"]', createElement()],
    ['[data-rankings-table="2"]', createElement()],
    ['[data-rankings-status]', {textContent: '正在載入排名…'}]
  ]);
  const root = {
    querySelector(selector) {
      return elements.get(selector);
    }
  };
  const fetchCalls = [];
  const timers = [];

  class StubImage {
    addEventListener() {}
    set src(value) {
      this.url = value;
    }
  }

  const context = {
    document: {
      querySelector(selector) {
        return selector === '[data-rankings-display]' ? root : null;
      },
      createElement
    },
    window: {
      location: {search: ''},
      addEventListener() {}
    },
    Image: StubImage,
    URLSearchParams,
    fetch(url, options) {
      fetchCalls.push({url, options});
      return Promise.resolve({
        ok: true,
        json() {
          return Promise.resolve({
            Rankings: [{
              Rank: 1,
              TeamId: 4400,
              Nickname: 'NKS Team',
              RankingPoints: 3,
              MatchPoints: 100,
              AutoFuelPoints: 20,
              TowerPoints: 10,
              Wins: 2,
              Losses: 0,
              Ties: 0,
              Disqualifications: 0,
              Played: 2
            }]
          });
        }
      });
    },
    setTimeout(callback, delay) {
      timers.push({callback, delay});
    },
    clearTimeout() {},
    console
  };
  vm.runInNewContext(rankingsScript, context);
  return {elements, fetchCalls, timers};
}

test('shared rankings script loads and renders data into its scoped display', async () => {
  const {elements, fetchCalls, timers} = createRankingsHarness();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/rankings');
  assert.equal(fetchCalls[0].options.cache, 'no-store');
  assert.equal(elements.get('[data-rankings-status]').textContent, '');
  const [body] = elements.get('[data-rankings-table="2"]').children;
  assert.equal(body.children[0].children[0].textContent, '1');
  assert.equal(body.children[0].children[2].textContent, '3');
  assert.equal(body.children[0].children[6].textContent, '2-0-0');
  assert.equal(timers[0].delay, 10000);
});
