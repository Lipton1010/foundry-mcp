// End-to-end checks without Foundry: starts hubs, loads the real module script
// against stubbed Foundry globals, and calls the tools over MCP HTTP.
// Everything here is simulated; see README "Verifying against a real world".
// Run with: npm test   (takes about 45 s because it waits out real reconnects)

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket as NodeWebSocket, WebSocketServer } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import * as page from './page.js';

const manifest = JSON.parse(readFileSync(new URL('../foundry-mcp/module.json', import.meta.url), 'utf8'));

// Every hub listens on a port the system picks and reports the one it got, so overlapping runs cannot meet.
let PORT; // no tokens, small log buffer
let TOKEN_PORT; // client token and pairing token required
let BARE_PORT; // no tokens, eval and read tools disabled, nothing connected: stands in for an impostor hub
let READ_PORT; // no tokens, eval disabled, read tools left on
let FRESH_PORT; // a config copied from the example: no tokens, no worlds, world-readable
let FAULT_PORT; // pairing token required; its sockets can be made to fail on send (test-fixtures/fault-send.mjs)
const TOKEN = 'correct-horse-battery'; // what MCP clients send
const MODULE_TOKEN = 'module-pairing-secret'; // what the module and the hub prove to each other
const ORIGIN = 'http://localhost:30000';
const tmp = mkdtempSync(join(tmpdir(), 'foundry-mcp-test-'));
const freshConfig = join(tmp, 'config.json');
writeFileSync(freshConfig, '{ "worlds": [] }');
chmodSync(freshConfig, 0o644);

const hubs = [];
// Starts a hub and resolves with the port it reports once it is listening.
function startHub(env, nodeArgs = []) {
  const base = { ...process.env };
  for (const key of Object.keys(base)) if (key.startsWith('FOUNDRY_MCP_')) delete base[key];
  const child = spawn(process.execPath, [...nodeArgs, 'index.js'], {
    cwd: import.meta.dirname,
    // Point at a config file that does not exist so a local config.json is never read.
    env: { ...base, FOUNDRY_MCP_CONFIG: join(tmp, 'none.json'), FOUNDRY_MCP_WORLDS: 'test-world', FOUNDRY_MCP_PORT: '0', ...env },
    stdio: ['ignore', 'inherit', 'pipe'],
  });
  hubs.push(child);
  return new Promise((resolve, reject) => {
    let seen = '';
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      seen += chunk;
      const port = seen.match(/MCP endpoint {2}http:\/\/127\.0\.0\.1:(\d+)\/mcp/)?.[1];
      if (port) resolve(Number(port));
    });
    child.on('exit', (code) => reject(new Error(`a hub exited with code ${code} before listening:\n${seen}`)));
  });
}
const noTokens = { FOUNDRY_MCP_TOKEN: '', FOUNDRY_MCP_MODULE_TOKEN: '' };
[PORT, TOKEN_PORT, BARE_PORT, READ_PORT, FRESH_PORT, FAULT_PORT] = await Promise.all([
  startHub({ ...noTokens, FOUNDRY_MCP_LOG_LIMIT: 60 }),
  startHub({ FOUNDRY_MCP_TOKEN: `${TOKEN} `, FOUNDRY_MCP_MODULE_TOKEN: MODULE_TOKEN }), // trailing space, as a shell can add
  startHub({ ...noTokens, FOUNDRY_MCP_ALLOW_EVAL: 'false', FOUNDRY_MCP_ALLOW_READ: 'false', FOUNDRY_MCP_ORIGINS: 'http://LOCALHOST:30000/' }), // origin as a person might type it
  startHub({ ...noTokens, FOUNDRY_MCP_ALLOW_EVAL: 'false' }),
  startHub({ FOUNDRY_MCP_CONFIG: freshConfig, FOUNDRY_MCP_WORLDS: '' }),
  startHub({ FOUNDRY_MCP_TOKEN: '', FOUNDRY_MCP_MODULE_TOKEN: MODULE_TOKEN }, ['--import', new URL('./test-fixtures/fault-send.mjs', import.meta.url).href]),
]);

async function mcp(method, params, { headers = {}, port = PORT, httpMethod = 'POST' } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: httpMethod,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: httpMethod === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) : undefined,
  });
  const text = await response.text();
  if (!response.ok) return { status: response.status, text };
  // The reply is either plain JSON or a one-event SSE stream.
  const json = text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data:')).slice(5);
  return JSON.parse(json);
}
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` }, port: TOKEN_PORT });
const callTool = async (name, args = {}, options) => (await mcp('tools/call', { name, arguments: args }, options)).result;
const payload = (result) => JSON.parse(result.content[0].text);
const evalCode = async (code, extra = {}, options) => payload(await callTool('foundry_eval', { code, ...extra }, options));
const getLogs = async (args = {}) => payload(await callTool('foundry_logs', args));
const getLogsFrom = async (options) => payload(await callTool('foundry_logs', { limit: 1 }, options));
const toolNames = async (options) => (await mcp('tools/list', {}, options)).result.tools.map((t) => t.name);
const ALL_TOOLS = [
  'foundry_status', 'foundry_documents', 'foundry_document', 'foundry_settings', 'foundry_scene', 'foundry_screenshot',
  'foundry_eval', 'foundry_update', 'foundry_undo', 'foundry_dice', 'foundry_changes', 'foundry_logs',
];

// --- Stub the slice of Foundry and the browser the module touches.
const hooks = {};
const settings = {
  'foundry-mcp.url': 'ws://evil.example:30199/foundry', 'foundry-mcp.token': '', 'foundry-mcp.pairingToken': '', 'foundry-mcp.allowNoToken': true,
  'core.defaultToken': { displayName: 20 }, 'weather.apiKey': 'sk-weather-123', 'weather.units': { unit: 'metric', hook: 'https://discord.com/api/v10/webhooks/1/zz-settings-hook-zz', auth: { password: 'zz-settings-pw-zz' }, profile: '{"user":"gm","password":"zz-settings-json-zz"}', room: JSON.stringify(JSON.stringify({ slug: 'table', passcode: 'zz-room-pass-zz' })), patron: 'gm.player@example.com' },
};
// What the read-only tools look at. A Foundry Collection is a Map that iterates its values.
class Collection extends Map {
  [Symbol.iterator]() {
    return this.values();
  }
}
const goblin = {
  id: 'g1', uuid: 'Actor.g1', documentName: 'Actor', name: 'Goblin Boss', type: 'npc', folder: { id: 'f1' },
  toObject: () => ({ _id: 'g1', name: 'Goblin Boss', system: { attributes: { hp: { value: 21, max: 21 } } }, items: [{ name: 'Scimitar' }] }),
};
// A world setting as Foundry stores it: a document holding the raw value.
const storedSetting = { id: 's1', uuid: 'Setting.s1', documentName: 'Setting', name: null, toObject: () => ({ key: 'weather.apiKey', value: '"sk-weather-123"' }) };
const registered = new Map(
  [
    ['foundry-mcp', 'token', 'client', 'Hub token'],
    ['core', 'defaultToken', 'world', 'SETTINGS.DefaultToken'],
    ['weather', 'apiKey', 'world', 'API key'],
    ['weather', 'units', 'world', 'Units'],
    ['weather', 'broken', 'world', undefined],
  ].map(([namespace, key, scope, name]) => [`${namespace}.${key}`, { namespace, key, scope, name }])
);
const actor = { name: 'Test Actor', flags: {}, toObject() { return { name: this.name, flags: this.flags }; } };
globalThis.Hooks = { once: (name, fn) => (hooks[name] = fn) };
globalThis.game = {
  settings: {
    register() {},
    settings: registered,
    get: (module, key) => {
      if (key === 'broken') throw new Error('weather.broken is not a registered setting');
      return settings[`${module}.${key}`];
    },
  },
  i18n: { localize: (text) => text.replace('SETTINGS.DefaultToken', 'Default Token') },
  collections: new Collection([
    ['Actor', new Collection([['g1', goblin], ['g2', { id: 'g2', uuid: 'Actor.g2', name: 'Goblin', type: 'npc', folder: null }]])],
    ['ChatMessage', new Collection([['c1', { id: 'c1', uuid: 'ChatMessage.c1' }]])],
    ['Setting', new Collection([['s1', storedSetting]])],
  ]),
  packs: new Collection([
    ['sys.monsters', {
      collection: 'sys.monsters', documentName: 'Actor', metadata: { label: 'Monsters' },
      index: new Collection([['m1', { _id: 'm1', name: 'Aberrant Tyrant', type: 'npc', uuid: 'Compendium.sys.monsters.Actor.m1' }], ['m2', { _id: 'm2', name: 'Zombie' }]]),
      getUuid: (id) => `Compendium.sys.monsters.Actor.${id}`,
    }],
  ]),
  user: { isGM: true, name: 'Gamemaster' },
  world: { id: 'test-world', title: 'Test World' },
  system: { id: 'some-system', title: 'Some System', version: '1.0.0' },
  version: '14.371',
  actors: Object.assign(new Map([['a1', actor]]), { getName: () => actor }),
  items: new Map(), scenes: Object.assign(new Map(), { active: null }), macros: new Map(), journal: new Map(),
  modules: [{ id: manifest.id, version: manifest.version, active: true }],
};
globalThis.fromUuid = async (uuid) => ({ 'Actor.g1': goblin, 'Setting.s1': storedSetting })[uuid] ?? null;
globalThis.canvas = { scene: null };
globalThis.window = new EventTarget();
setMaxListeners(50, globalThis.window); // every module copy a check loads adds its listeners
globalThis.location = { origin: ORIGIN };
// The browser's WebSocket, played by the `ws` client (Node 20 has none built in),
// which also lets the test set the Origin header a browser would send.
const moduleSockets = [];
globalThis.WebSocket = class extends NodeWebSocket {
  constructor(url) {
    super(url, { headers: { origin: ORIGIN } });
    moduleSockets.push(this);
    this.addEventListener('close', (event) => (this.closeCode = event.code));
  }
};
// Loads another copy of the real module script, as a second browser tab would.
let copies = 0;
async function startModule(url, token, beforeReady, { allowNoToken = true } = {}) {
  settings['foundry-mcp.url'] = url;
  settings['foundry-mcp.pairingToken'] = token;
  settings['foundry-mcp.allowNoToken'] = allowNoToken;
  // A real second instance needs a second file: Node reuses the module for a URL that differs only by query.
  const copy = join(tmp, `bridge-${++copies}.mjs`);
  copyFileSync(new URL('../foundry-mcp/scripts/bridge.js', import.meta.url), copy);
  const registered = hooks.ready;
  await import(pathToFileURL(copy).href);
  assert.notEqual(hooks.ready, registered, 'a separate module instance was loaded');
  hooks.init();
  beforeReady?.();
  hooks.ready();
  await sleep(600);
}
// A hand-rolled socket for playing a second tab, a hostile page, or a client with the wrong token.
// `firstMessage` replaces the hello; `claimedWorld` is what a relay would rewrite the hello to say.
// `reported` overrides what the module says about itself (and proves); `relayed` what reaches the hub instead.
const sign = (key, text) => createHmac('sha256', key).update(text).digest();
const bindingOf = (hello, hubNonce) => [hello.nonce, hubNonce, hello.protocol, hello.world, hello.core, hello.system, hello.session].join('\n');
function rawSocket(port, origin, token, { firstMessage, claimedWorld, reported = {}, relayed = {}, hubToken = MODULE_TOKEN } = {}) {
  const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/foundry`, { headers: { origin } });
  const hello = { protocol: 7, session: 's', world: 'test-world', core: '14', system: 'y', nonce: 'abc', ...reported };
  const sent = { ...hello, world: claimedWorld ?? hello.world, ...relayed };
  return new Promise((resolve) => {
    ws.addEventListener('open', () => ws.send(firstMessage ?? JSON.stringify({ hello: sent })));
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.challenge) {
        const expected = sign(hubToken, `hub\n${bindingOf(sent, msg.challenge.nonce)}`).toString('hex');
        assert.equal(msg.challenge.proof, expected, 'the hub proves it knows the pairing token');
        ws.send(JSON.stringify({ proof: sign(token ?? '', `module\n${bindingOf(hello, msg.challenge.nonce)}`).toString('hex') }));
      } else resolve({ ws, outcome: msg.welcome ? 'welcomed' : 'other' });
    });
    ws.addEventListener('close', (event) => resolve({ outcome: 'closed', code: event.code }));
    ws.addEventListener('error', () => resolve({ outcome: 'rejected' }));
  });
}
// The slice of foundry.utils and foundry.data.operators the page code uses, behaving as Foundry 14's do.
const own = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key);
const foundryUtils = {
  getProperty: (object, path) => path.split('.').reduce((value, key) => (own(value, key) ? value[key] : undefined), object),
  hasProperty: (object, path) => {
    let value = object;
    for (const key of path.split('.')) {
      if (!own(value, key)) return false;
      value = value[key];
    }
    return true;
  },
  setProperty: (object, path, value) => {
    const keys = path.split('.');
    const last = keys.pop();
    let target = object;
    for (const key of keys) target = own(target, key) && typeof target[key] === 'object' ? target[key] : (target[key] = {});
    target[last] = value;
    return true;
  },
  deepClone: (value) => (value === undefined ? undefined : structuredClone(value)),
  expandObject: (object) => {
    const out = {};
    for (const [path, value] of Object.entries(object)) foundryUtils.setProperty(out, path, value);
    return out;
  },
};
class ForcedDeletion {
  toJSON() {
    return { __$OPERATOR$__: 'ForcedDeletion' };
  }
}
class ForcedReplacement {
  constructor(value) {
    this.value = value;
  }
  toJSON() {
    return { __$OPERATOR$__: 'ForcedReplacement', value: this.value };
  }
}
const fixture = await import('./test-fixtures/modules/fake-automation/scripts/workflow.js');
globalThis.fakeAutomation = fixture;

// Wait for something to become true instead of guessing how long it takes.
const until = async (probe, what) => {
  for (let tries = 0; tries < 200; tries++) {
    const value = await probe();
    if (value) return value;
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
};

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
};

try {
  await import('../foundry-mcp/scripts/bridge.js');
  hooks.init();

  // ------------------------------------------------------------ basic tools
  await check('tools refuse politely while Foundry is not connected', async () => {
    const result = await callTool('foundry_status');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not connected/);
  });

  await check('module refuses a hub address that is not on this computer', async () => {
    hooks.ready();
    await sleep(300);
    assert.equal(moduleSockets.length, 0);
  });

  await check('an error raised before the hub connection is delivered after it', async () => {
    console.error('early start-up failure');
    settings['foundry-mcp.url'] = `ws://127.0.0.1:${PORT}/foundry`;
    hooks.ready();
    await sleep(500);
    const logs = await getLogs({ contains: 'early start-up' });
    assert.equal(logs.connected, true);
    assert.equal(logs.entries.length, 1);
    assert.equal(logs.entries[0].level, 'error');
  });

  await check('lists the twelve tools', async () => {
    assert.deepEqual(await toolNames(), ALL_TOOLS);
  });

  await check('status reports world, page session and system without assuming dnd5e', async () => {
    const status = payload(await callTool('foundry_status')).result;
    assert.equal(status.world, 'test-world');
    assert.equal(status.system, 'some-system');
    assert.match(status.session, /^[a-z0-9]+$/);
    assert.equal(status.viewedLevel, null);
  });

  await check('a call meant for another world or an earlier page runs nothing', async () => {
    const { session } = payload(await callTool('foundry_status')).result;
    for (const [args, expected] of [
      [{ expectedWorld: 'other-world' }, /expected world "other-world", but "test-world" is connected/],
      [{ expectedSession: 'stale' }, /expected page session "stale"/],
    ]) {
      const refused = await callTool('foundry_eval', { code: 'globalThis.ranInWrongWorld = true; return 1', ...args });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, expected);
      const dice = await callTool('foundry_dice', { seed: 1, ...args });
      assert.match(dice.content[0].text, expected);
    }
    assert.equal(globalThis.ranInWrongWorld, undefined);
    assert.equal((await evalCode('return 9', { expectedWorld: 'test-world', expectedSession: session })).result, 9);
  });

  // --------------------------------------------------------- read-only tools
  await check('documents are listed by collection and compendium, searched by name, and read by UUID', async () => {
    const read = async (name, args) => payload(await callTool(name, args)).result;
    assert.deepEqual(await read('foundry_documents', {}), {
      collections: { Actor: 2, ChatMessage: 1 },
      packs: [{ id: 'sys.monsters', label: 'Monsters', documentName: 'Actor', size: 2 }],
    });
    assert.deepEqual(await read('foundry_documents', { type: 'Actor', name: 'BOSS' }), {
      type: 'Actor', total: 1, documents: [{ id: 'g1', name: 'Goblin Boss', type: 'npc', folder: 'f1', uuid: 'Actor.g1' }],
    });
    const limited = await read('foundry_documents', { type: 'Actor', limit: 1 });
    assert.equal(limited.total, 2);
    assert.equal(limited.documents.length, 1);
    assert.equal(limited.nextOffset, 1, 'a page that is not the last says where the next starts');
    const second = await read('foundry_documents', { type: 'Actor', limit: 1, offset: limited.nextOffset });
    assert.deepEqual([second.total, second.documents.map((d) => d.id), second.nextOffset], [2, ['g2'], undefined]);
    // A document with no name (a chat message) is listed, and matches no name search.
    assert.deepEqual((await read('foundry_documents', { type: 'ChatMessage' })).documents, [{ id: 'c1', name: null, type: null, folder: null, uuid: 'ChatMessage.c1' }]);
    assert.equal((await read('foundry_documents', { type: 'ChatMessage', name: 'x' })).total, 0);
    assert.deepEqual((await read('foundry_documents', { pack: 'sys.monsters' })).documents, [
      { id: 'm1', name: 'Aberrant Tyrant', type: 'npc', folder: null, uuid: 'Compendium.sys.monsters.Actor.m1' },
      { id: 'm2', name: 'Zombie', type: null, folder: null, uuid: 'Compendium.sys.monsters.Actor.m2' },
    ]);
    assert.equal((await read('foundry_document', { uuid: 'Actor.g1' })).data.items[0].name, 'Scimitar');
    assert.deepEqual(await read('foundry_document', { uuid: 'Actor.g1', fields: ['name', 'system.attributes.hp', 'system.nothing.here', 'constructor', 'name.length'] }), {
      uuid: 'Actor.g1', documentName: 'Actor',
      fields: { name: 'Goblin Boss', 'system.attributes.hp': { value: 21, max: 21 }, 'system.nothing.here': null, constructor: null, 'name.length': null },
    });
    for (const [name, args, expected] of [
      ['foundry_documents', { type: 'Nonsense' }, /No world collection of "Nonsense". This world has: Actor, ChatMessage/],
      ['foundry_documents', { pack: 'no.such' }, /No compendium "no.such"/],
      ['foundry_document', { uuid: 'Actor.gone' }, /Nothing found at "Actor.gone"/],
      // Stored settings hold raw values, so they are not reachable as documents: that would sidestep foundry_settings.
      ['foundry_documents', { type: 'Setting' }, /Settings are read with foundry_settings/],
      ['foundry_document', { uuid: 'Setting.s1' }, /Settings are read with foundry_settings/],
    ]) {
      const result = await callTool(name, args);
      assert.equal(result.isError, true);
      assert.match(payload(result).error.message, expected);
    }
    // Arguments of the wrong shape never reach Foundry.
    assert.equal((await callTool('foundry_documents', { limit: 100000 })).isError, true);
    assert.equal((await callTool('foundry_document', {})).isError, true);
  });

  await check('arguments to the read-only tools are data, never code', async () => {
    const hostile = '"); globalThis.injected = true; ("\'`${globalThis.injected = true}`\n\u2028</script>\\';
    const missing = await callTool('foundry_document', { uuid: hostile, fields: [hostile, '__proto__.polluted'] });
    assert.equal(payload(missing).error.message, `Nothing found at "${hostile}".`);
    assert.equal(payload(await callTool('foundry_documents', { type: 'Actor', name: hostile })).result.total, 0);
    assert.match(payload(await callTool('foundry_documents', { pack: hostile })).error.message, /No compendium/);
    assert.equal(payload(await callTool('foundry_settings', { namespace: hostile, contains: hostile })).result.total, 0);
    // A key the tool does not define is dropped before the code is built.
    assert.equal(payload(await callTool('foundry_documents', { type: 'Actor', code: 'globalThis.injected = true' })).result.total, 2);
    assert.equal(globalThis.injected, undefined);
    assert.equal({}.polluted, undefined);
  });

  await check('settings are read, a text value under a credential-like key is withheld, and an unreadable setting does not cost the rest', async () => {
    settings['foundry-mcp.token'] = 'the-hub-token-itself';
    try {
      const all = payload(await callTool('foundry_settings')).result;
      assert.equal(all.total, 5);
      const byKey = Object.fromEntries(all.settings.map((setting) => [`${setting.namespace}.${setting.key}`, setting]));
      assert.match(byKey['foundry-mcp.token'].withheld, /credential/);
      assert.match(byKey['weather.apiKey'].withheld, /credential/);
      assert.ok(!JSON.stringify(all).includes('the-hub-token-itself') && !JSON.stringify(all).includes('sk-weather-123'));
      // "Token" is an everyday word in Foundry: a setting that is not text is shown.
      assert.deepEqual(byKey['core.defaultToken'], { namespace: 'core', key: 'defaultToken', scope: 'world', name: 'Default Token', value: { displayName: 20 } });
      assert.deepEqual(byKey['weather.units'].value, { unit: 'metric', hook: 'https://discord.com/api/v10/webhooks/1/[withheld]', auth: { password: '[withheld]' }, profile: '{"user":"gm","password":"[withheld]"}', room: JSON.stringify(JSON.stringify({ slug: 'table', passcode: '[withheld]' })), patron: '[withheld: email]' }, 'webhook URLs and nested credentials in a value are withheld');
      assert.match(byKey['weather.broken'].unreadable, /not a registered setting/);
      assert.equal(byKey['weather.broken'].name, null);
      assert.deepEqual(payload(await callTool('foundry_settings', { namespace: 'weather', contains: 'UNIT' })).result.settings.map((setting) => setting.key), ['units']);
      // A module's session and a supporter tier are private too (Moulinette's session_ID, DDB Importer's patreon-tier).
      registered.set('moulinette.session_ID', { namespace: 'moulinette', key: 'session_ID', scope: 'world', name: 'Session' });
      registered.set('ddb-importer.patreon-tier', { namespace: 'ddb-importer', key: 'patreon-tier', scope: 'world', name: 'Tier' });
      settings['moulinette.session_ID'] = 'zz-session-zz';
      settings['ddb-importer.patreon-tier'] = 'GOD';
      // D&D Beyond Gamelog keeps the D&D Beyond login cookie as a client setting.
      registered.set('ddb-game-log.ddbCobalt', { namespace: 'ddb-game-log', key: 'ddbCobalt', scope: 'client', name: 'Cobalt' });
      settings['ddb-game-log.ddbCobalt'] = 'zz-cobalt-cookie-zz';
      try {
        for (const namespace of ['moulinette', 'ddb-importer', 'ddb-game-log']) {
          const [row] = payload(await callTool('foundry_settings', { namespace })).result.settings;
          assert.match(row.withheld, /credential/, namespace);
        }
      } finally {
        registered.delete('moulinette.session_ID');
        registered.delete('ddb-importer.patreon-tier');
        registered.delete('ddb-game-log.ddbCobalt');
      }
      // Doubly encoded JSON too long to unwrap is withheld whole.
      const units = settings['weather.units'];
      settings['weather.units'] = { huge: JSON.stringify(JSON.stringify({ apiKey: 'zz-huge-zz', pad: 'x'.repeat(110_000) })) };
      try {
        assert.deepEqual(payload(await callTool('foundry_settings', { namespace: 'weather', contains: 'UNIT' })).result.settings[0].value, { huge: '[withheld: too long to check for credentials]' });
      } finally {
        settings['weather.units'] = units;
      }
      assert.deepEqual(payload(await callTool('foundry_settings', { contains: 'default token' })).result.settings.map((setting) => setting.key), ['defaultToken']);
      const firstPage = payload(await callTool('foundry_settings', { limit: 2 })).result;
      assert.deepEqual([firstPage.total, firstPage.settings.length, firstPage.nextOffset], [5, 2, 2]);
      const lastPage = payload(await callTool('foundry_settings', { limit: 2, offset: 4 })).result;
      assert.deepEqual([lastPage.settings.map((setting) => setting.key), lastPage.nextOffset], [['broken'], undefined]);
    } finally {
      settings['foundry-mcp.token'] = '';
    }
  });

  await check('eval reads an actor, writes a flag and returns console output', async () => {
    const reply = await evalCode(`const a = game.actors.getName('Test Actor'); a.flags.mcp = { ok: true }; console.log('wrote flag'); return a;`);
    assert.deepEqual(reply.result, { name: 'Test Actor', flags: { mcp: { ok: true } } });
    assert.deepEqual(reply.logs, [{ level: 'log', text: 'wrote flag' }]);
    assert.equal(typeof reply.logSeq, 'number');
  });

  await check('eval reports thrown errors', async () => {
    const result = await callTool('foundry_eval', { code: `await null; throw new TypeError('boom');` });
    assert.equal(result.isError, true);
    assert.equal(payload(result).error.message, 'boom');
  });

  await check('a thrown value that cannot be read is reported and does not leak a slot', async () => {
    const hostile = `throw { get name() { throw new Error('no'); }, get message() { throw new Error('no'); } };`;
    // One at a time, and more of them than there are slots: if each leaked a slot, the later ones would be refused.
    for (let i = 0; i < 20; i++) {
      const reply = await callTool('foundry_eval', { code: hostile });
      assert.equal(reply.isError, true);
      assert.equal(payload(reply).error.name, '[Unreadable]', `call ${i + 1}`);
    }
    assert.equal((await evalCode('return 5')).result, 5);
  });

  await check('eval serializes awkward values', async () => {
    const reply = await evalCode(`const o = { big: 10n, when: new Date(0), set: new Set([1]) }; o.self = o; return o;`);
    assert.deepEqual(reply.result, { big: '10', when: '1970-01-01T00:00:00.000Z', set: [1], self: '[Circular]' });
    const odd = await evalCode(`return { bad: new Date('nope'), bytes: new Uint8Array(1000), map: new Map([['a', 1]]), get boom() { throw new Error('getter'); } };`);
    assert.deepEqual(odd.result, { bad: 'Invalid Date', bytes: '[Uint8Array 1000 bytes]', map: { a: 1 }, boom: '[Unreadable]' });
    const loops = await evalCode(`const m = new Map(); m.set('self', m); const s = new Set(); s.add(s); return { m, s, viaToObject: { toObject: () => 'plain' } };`);
    assert.deepEqual(loops.result, { m: { self: '[Circular]' }, s: ['[Circular]'], viaToObject: 'plain' });
    // A Foundry Collection is a Map that iterates its values, not its entries (found against a real world: `return game.actors`).
    const collection = await evalCode(`class Collection extends Map { [Symbol.iterator]() { return this.values(); } }
      return new Collection([['a1', game.actors.get('a1')], ['n', 2]]);`);
    assert.deepEqual(collection.result, { a1: { name: 'Test Actor', flags: { mcp: { ok: true } } }, n: 2 });
    // A key named "__proto__" (a flags object can have one) is data like any other key.
    const proto = await callTool('foundry_eval', { code: `return { map: new Map([['__proto__', { a: 1 }], ['z', 2]]), plain: JSON.parse('{"__proto__": 5, "y": 1}') };` });
    assert.equal(JSON.stringify(JSON.parse(proto.content[0].text).result), '{"map":{"__proto__":{"a":1},"z":2},"plain":{"__proto__":5,"y":1}}');
  });

  await check('a timeout returns promptly and aborts the signal given to the code', async () => {
    const result = await callTool('foundry_eval', {
      code: `await new Promise((resolve) => signal.addEventListener('abort', resolve)); globalThis.sawAbort = true;`,
      timeoutMs: 1000,
    });
    assert.match(result.content[0].text, /Timed out/);
    await sleep(200);
    assert.equal((await evalCode('return globalThis.sawAbort === true')).result, true);
  });

  await check('concurrent evaluations are answered separately and capped', async () => {
    // Each call waits at a gate, so all sixteen are provably still running when the seventeenth arrives.
    globalThis.gate = [];
    const calls = Array.from({ length: 17 }, (_, i) => callTool('foundry_eval', { code: `await new Promise((r) => globalThis.gate.push(r)); return ${i};` }));
    await Promise.race(calls); // the refusal is the only one that can finish
    assert.equal(globalThis.gate.length, 16);
    globalThis.gate.forEach((open) => open());
    const replies = await Promise.all(calls);
    const refused = replies.filter((r) => r.isError);
    assert.equal(refused.length, 1);
    assert.match(refused[0].content[0].text, /already running/);
    assert.deepEqual(replies.filter((r) => !r.isError).map((r) => payload(r).result), Array.from({ length: 16 }, (_, i) => i));
  });

  await check('a console line is turned into text once, however many evaluations are listening', async () => {
    // Counted, not timed: three evaluations wait at a gate while something logs an object.
    globalThis.gate = [];
    const calls = Array.from({ length: 3 }, () => evalCode(`await new Promise((r) => globalThis.gate.push(r)); return 1;`));
    await until(() => globalThis.gate.length === 3, 'three evaluations to be running');
    let serialized = 0;
    console.warn('watched', { toObject() { serialized += 1; return { hp: 7 }; } });
    assert.equal(serialized, 1, 'serialized once for three captures and the log buffer');
    // A huge object costs a bounded amount of work, because a line keeps only 8000 characters of it.
    let reads = 0;
    const big = {};
    for (let i = 0; i < 20_000; i++) Object.defineProperty(big, `k${i}`, { enumerable: true, get: () => ((reads += 1), i) });
    console.warn(big);
    assert.ok(reads <= 5000, `read ${reads} of 20000 properties`);
    // console.log is kept by nobody once no evaluation is listening, so it is not serialized at all.
    globalThis.gate.forEach((open) => open());
    const replies = await Promise.all(calls);
    for (const reply of replies) {
      assert.equal(reply.logs[0].text, 'watched {"hp":7}');
      assert.equal(reply.logs[1].text.length, 8000);
    }
    serialized = 0;
    console.log('unwatched', { toObject() { serialized += 1; return {}; } });
    assert.equal(serialized, 0);
  });

  // ------------------------------------------------- document changes and dice
  await check('eval lists the document changes seen while it ran; later ones, secrets withheld, come from foundry_changes', async () => {
    const before = await evalCode('return 1;');
    assert.equal(before.changes, undefined, 'no tracking without Foundry hooks');
    assert.equal(before.changesSeq, undefined);
    assert.match(before.changesUnavailable, /no hooks/);
    // The hook and document API the tracker uses, as Foundry 14 provides it.
    const handlers = {};
    let hookId = 0;
    Hooks.on = (name, fn) => ((handlers[name] ??= []).push({ id: ++hookId, fn }), hookId);
    Hooks.off = (name, id) => (handlers[name] = (handlers[name] ?? []).filter((entry) => entry.id !== id));
    Hooks.fire = (name, ...args) => (handlers[name] ?? []).forEach((entry) => entry.fn(...args));
    globalThis.handlers = handlers;
    globalThis.CONST = { ALL_DOCUMENT_TYPES: ['Actor', 'Item', 'User', 'Setting', 'ChatMessage', 'ActiveEffect'] };
    globalThis.foundry = { utils: foundryUtils, data: { operators: { ForcedDeletion, ForcedReplacement } } };
    game.user.id = 'gm1';
    game.users = new Collection([['gm1', { name: 'Gamemaster', isGM: true }], ['p1', { name: 'Player', isGM: false }]]);
    globalThis.testHero = { documentName: 'Actor', uuid: 'Actor.h1', name: 'Hero', parent: null, type: 'character', _source: { system: { hp: 10 } } };
    // In Foundry the hooks exist before the first call; here they arrived late, so the next call sets tracking up.
    assert.equal(payload(await callTool('foundry_changes')).matched, 0);

    const reply = await evalCode(`
      const hero = globalThis.testHero;
      const options = {}; // Foundry passes one options object to an update's preUpdate and update hooks
      Hooks.fire('preUpdateActor', hero, { system: { hp: 4 } }, options, 'gm1');
      hero._source.system.hp = 4;
      Hooks.fire('updateActor', hero, { _id: 'h1', system: { hp: 4 }, _stats: { modifiedTime: 1 } }, options, 'gm1');
      Hooks.fire('updateActor', hero, { _id: 'h1', _stats: { modifiedTime: 2 } }, {}, 'gm1'); // nothing changed: not recorded
      Hooks.fire('createItem', { documentName: 'Item', uuid: 'Actor.h1.Item.i1', name: 'Sword', type: 'weapon', parent: hero }, {}, 'gm1');
      return 'done';`);
    assert.equal(reply.result, 'done');
    assert.deepEqual(reply.changes.map((change) => [change.action, change.uuid]), [['update', 'Actor.h1'], ['create', 'Actor.h1.Item.i1']]);
    assert.deepEqual(reply.changes[0].changes, [{ path: 'system.hp', value: 4, before: 10 }]);
    assert.equal(reply.changes[0].user, 'Gamemaster');
    assert.equal(reply.changes[0].self, true);
    assert.equal(reply.changes[1].parent, 'Actor.h1');
    assert.equal(typeof reply.changesSeq, 'number');
    assert.equal(reply.session, payload(await callTool('foundry_status')).result.session);

    // After the call returned: a player's changes, with Foundry's deletion operator, a deleted document and secrets,
    // including secrets inside a setting's stored value.
    Hooks.fire('updateUser', { documentName: 'User', uuid: 'User.p1', name: 'Player' }, { password: 'hunter2hunter2', flags: { mod: { old: new ForcedDeletion() }, x: { '-=gone': null } } }, {}, 'p1');
    Hooks.fire('updateSetting', { documentName: 'Setting', uuid: 'Setting.s9', key: 'weather.apiKey' }, { value: '"sk-live-1"' }, {}, 'gm1');
    const service = { documentName: 'Setting', uuid: 'Setting.s8', key: 'weather.service', toObject: () => ({ key: 'weather.service', value: '{"url":"https://w.example","auth":{"password":"zz-pw-zz"}}' }) };
    Hooks.fire('updateSetting', service, { value: '{"url":"https://w.example","auth":{"password":"zz-pw-zz"}}' }, {}, 'gm1');
    Hooks.fire('deleteSetting', service, {}, 'gm1');
    Hooks.fire('deleteActor', { documentName: 'Actor', uuid: 'Actor.h2', name: 'Old', type: 'npc', toObject: () => ({ name: 'Old', flags: { mod: { apiKey: 'abc123secret', note: 'kept' } } }) }, {}, 'p1');

    const later = payload(await callTool('foundry_changes', { since: reply.changesSeq, session: reply.session }));
    assert.equal(later.matched, 7);
    assert.equal(later.pageReloaded, undefined);
    const [, , user, setting, serviceUpdate, serviceDeleted, removed] = later.entries;
    assert.equal(user.self, false);
    assert.equal(user.user, 'Player');
    assert.deepEqual(user.changes, [{ path: 'password', value: '[withheld]' }, { path: 'flags.mod.old', deleted: true }, { path: 'flags.x.gone', deleted: true }]);
    assert.deepEqual(setting.changes, [{ path: 'value', value: '[withheld]' }]);
    assert.deepEqual(serviceUpdate.changes, [{ path: 'value', value: '{"url":"https://w.example","auth":{"password":"[withheld]"}}' }]);
    assert.deepEqual(serviceDeleted.data, { key: 'weather.service', value: '{"url":"https://w.example","auth":{"password":"[withheld]"}}' });
    assert.deepEqual(removed.data, { name: 'Old', flags: { mod: { apiKey: '[withheld]', note: 'kept' } } });
    for (const secret of ['hunter2', 'sk-live', 'abc123secret', 'zz-pw-zz']) assert.ok(!JSON.stringify(later).includes(secret), secret);

    // A cursor from a page that has since reloaded is not applied to the new page's numbering.
    const stale = payload(await callTool('foundry_changes', { since: 10_000, session: 'an-earlier-page' }));
    assert.match(stale.pageReloaded, /reloaded/);
    assert.equal(stale.matched, later.lastSeq, 'every change on this page is listed instead');

    const scoped = payload(await callTool('foundry_changes', { since: reply.changesSeq, uuid: 'Actor.h1' }));
    assert.deepEqual(scoped.entries.map((entry) => entry.uuid), ['Actor.h1', 'Actor.h1.Item.i1'], 'a uuid includes the documents embedded in it');
    assert.equal(payload(await callTool('foundry_changes', { documentName: 'Setting' })).matched, 3);
    // Paging back from the newest.
    const newest = payload(await callTool('foundry_changes', { since: reply.changesSeq, limit: 2 }));
    assert.deepEqual(newest.entries.map((entry) => entry.action), ['delete', 'delete']);
    const older = payload(await callTool('foundry_changes', { since: reply.changesSeq, limit: 2, before: newest.olderBefore }));
    assert.deepEqual(older.entries.map((entry) => entry.documentName), ['Setting', 'Setting']);

    // Credentials inside arrays and objects, in new values and in the earlier values of a deleted subtree.
    const vault = { documentName: 'Actor', uuid: 'Actor.v1', name: 'Vault', parent: null, _source: { flags: { mod: { creds: { apiKey: 'zz-old-key-zz', note: 'kept' } } } } };
    const cursor = payload(await callTool('foundry_changes')).lastSeq;
    const own = {};
    Hooks.fire('preUpdateActor', vault, { flags: { mod: { '-=creds': null } } }, own, 'gm1');
    Hooks.fire('updateActor', vault, { flags: { mod: { '-=creds': null } } }, own, 'gm1');
    Hooks.fire('updateActor', vault, { flags: { mod: { list: [{ password: 'zz-in-array-zz' }], apiKeys: ['zz-key-list-zz'] } } }, {}, 'gm1');
    // Foundry's own "token" and "key" fields are kept only in the document type and at the path where Foundry puts
    // them (a chat message's speaker token id, an Active Effect change's attribute path), holding what Foundry puts
    // there. The same names in a module's flags, or holding something else, are withheld.
    const message = { documentName: 'ChatMessage', uuid: 'ChatMessage.m1', name: null, parent: null };
    const effect = { documentName: 'ActiveEffect', uuid: 'Actor.v1.ActiveEffect.e1', name: 'Shield', parent: vault };
    Hooks.fire('updateChatMessage', message, { speaker: { token: 'KxeEuSgHRRZueFXj', accessToken: 'zz-access-zz' } }, {}, 'gm1');
    Hooks.fire('updateActiveEffect', effect, { system: { changes: [{ key: 'system.attributes.ac.bonus', value: '2' }] } }, {}, 'gm1');
    Hooks.fire('updateActor', vault, { flags: { integration: { token: 'zzSecret01234567', key: 'zz-plain-key-zz' }, mod: { speaker: { token: 'KxeEuSgHRRZueFXj' }, changes: [{ key: 'system.attributes.ac.bonus' }] } } }, {}, 'gm1');
    Hooks.fire('updateChatMessage', message, { speaker: { token: 'zz-not-an-id-zz' } }, {}, 'gm1');
    // A module that keeps a profile as text holding JSON.
    Hooks.fire('updateActor', vault, { flags: { mod: { profile: '{"url":"https://w.example","password":"zz-json-zz"}' } } }, {}, 'gm1');
    // Malformed JSON (a trailing comma) and a repeated key cannot carry a credential through either.
    Hooks.fire('updateActor', vault, { flags: { mod: { broken: '{"password":"zz-bad-json-zz",}', twice: '{"password":"zz-first-zz","password":null}', label: '[Homebrew] Sword' } } }, {}, 'gm1');
    // JSON encoded as a string twice over.
    Hooks.fire('updateActor', vault, { flags: { mod: { wrapped: JSON.stringify(JSON.stringify({ password: 'zz-wrapped-zz', user: 'gm' })) } } }, {}, 'gm1');
    // A webhook URL carries its secret in itself, whatever the field is called.
    // Moulinette keeps the GM's cloud session in a setting; it is withheld whole, before and after.
    Hooks.fire('updateSetting', { documentName: 'Setting', uuid: 'Setting.s5', key: 'moulinette.session_ID' }, { value: JSON.stringify('zz-moul-session-zz') }, {}, 'gm1');
    // DDB Importer keeps the GM's Patreon email in a world setting.
    Hooks.fire('updateSetting', { documentName: 'Setting', uuid: 'Setting.s6', key: 'ddb-importer.patreon-user' }, { value: JSON.stringify('zz.patron@example.com') }, {}, 'gm1');
    // dddice keeps a private room's passcode in its settings.
    Hooks.fire('updateSetting', { documentName: 'Setting', uuid: 'Setting.s7', key: 'dddice.room' }, { value: JSON.stringify(JSON.stringify({ slug: 'table', passcode: 'zz-dddice-zz' })) }, {}, 'gm1');
    Hooks.fire('updateActor', vault, { flags: { mod: { history: [{ url: 'https://discord.com/api/webhooks/123456/zz-hook-secret-zz', note: 'kept' }, { url: 'https://discord.com/api/v10/webhooks/123456/zz-hook-v10-zz' }] } } }, {}, 'gm1');
    // The same, but far too long to unwrap.
    Hooks.fire('updateActor', vault, { flags: { mod: { bulky: JSON.stringify(JSON.stringify({ apiKey: 'zz-bulky-zz', template: 'x'.repeat(110_000) })) } } }, {}, 'gm1');
    const nested = payload(await callTool('foundry_changes', { since: cursor }));
    assert.ok(!/zz-|zzSecret/.test(JSON.stringify(nested)), 'no credential is reported at any depth');
    assert.deepEqual(nested.entries[0].changes, [{ path: 'flags.mod.creds', deleted: true, before: { apiKey: '[withheld]', note: 'kept' } }]);
    assert.deepEqual(nested.entries[1].changes, [{ path: 'flags.mod.list', value: [{ password: '[withheld]' }] }, { path: 'flags.mod.apiKeys', value: ['[withheld]'] }]);
    assert.deepEqual(nested.entries[2].changes, [
      { path: 'speaker.token', value: 'KxeEuSgHRRZueFXj' },
      { path: 'speaker.accessToken', value: '[withheld]' },
    ]);
    assert.deepEqual(nested.entries[3].changes, [{ path: 'system.changes', value: [{ key: 'system.attributes.ac.bonus', value: '2' }] }]);
    assert.deepEqual(nested.entries[4].changes, [
      { path: 'flags.integration.token', value: '[withheld]' },
      { path: 'flags.integration.key', value: '[withheld]' },
      { path: 'flags.mod.speaker.token', value: '[withheld]' },
      { path: 'flags.mod.changes', value: [{ key: '[withheld]' }] },
    ]);
    assert.deepEqual(nested.entries[5].changes, [{ path: 'speaker.token', value: '[withheld]' }]);
    assert.deepEqual(nested.entries[6].changes, [{ path: 'flags.mod.profile', value: '{"url":"https://w.example","password":"[withheld]"}' }]);
    assert.deepEqual(nested.entries[7].changes, [
      { path: 'flags.mod.broken', value: '[withheld: not readable as JSON]' },
      { path: 'flags.mod.twice', value: '{"password":null}' },
      { path: 'flags.mod.label', value: '[Homebrew] Sword' },
    ]);
    assert.deepEqual(nested.entries[8].changes, [{ path: 'flags.mod.wrapped', value: JSON.stringify(JSON.stringify({ password: '[withheld]', user: 'gm' })) }]);
    assert.deepEqual(nested.entries[9].changes, [{ path: 'value', value: '[withheld]' }]);
    nested.entries.splice(9, 1);
    assert.deepEqual(nested.entries[9].changes, [{ path: 'value', value: '[withheld]' }], 'withheld whole by its name');
    nested.entries.splice(9, 1);
    assert.deepEqual(nested.entries[9].changes, [{ path: 'value', value: JSON.stringify(JSON.stringify({ slug: 'table', passcode: '[withheld]' })) }]);
    nested.entries.splice(9, 1);
    assert.deepEqual(nested.entries[9].changes, [{ path: 'flags.mod.history', value: [{ url: 'https://discord.com/api/webhooks/123456/[withheld]', note: 'kept' }, { url: 'https://discord.com/api/v10/webhooks/123456/[withheld]' }] }]);
    assert.deepEqual(nested.entries[10].changes, [{ path: 'flags.mod.bulky', value: '[withheld: too long to check for credentials]' }]);

    // Earlier values are copied when the update is sent: Foundry changes the source objects in place afterwards.
    const shape = { documentName: 'Actor', uuid: 'Actor.s1', name: 'Shape', parent: null, _source: { flags: { mod: { x: 1, y: 2 } } } };
    const replace = {};
    const sinceShape = payload(await callTool('foundry_changes')).lastSeq;
    Hooks.fire('preUpdateActor', shape, { flags: { mod: new ForcedReplacement({ x: 9 }) } }, replace, 'gm1');
    shape._source.flags.mod.x = 9; // in place, as Foundry does
    delete shape._source.flags.mod.y;
    Hooks.fire('updateActor', shape, { flags: { mod: new ForcedReplacement({ x: 9 }) } }, replace, 'gm1');
    assert.deepEqual(payload(await callTool('foundry_changes', { since: sinceShape })).entries[0].changes, [{ path: 'flags.mod', value: { x: 9 }, before: { x: 1, y: 2 } }]);

    // Each update made from this tab is matched to its own earlier values, however updates to one document overlap;
    // one made elsewhere (another user, or the same account in another tab) gets none rather than someone else's.
    const overlap = payload(await callTool('foundry_changes')).lastSeq;
    const pair = { documentName: 'Actor', uuid: 'Actor.p2', name: 'Pair', parent: null, _source: { system: { hp: 1 } } };
    const [a, b, c] = [{}, {}, {}];
    Hooks.fire('preUpdateActor', pair, { system: { hp: 2 } }, a, 'gm1');
    Hooks.fire('preUpdateActor', pair, { system: { hp: 3 } }, b, 'gm1');
    Hooks.fire('updateActor', pair, { system: { hp: 2 } }, a, 'gm1');
    pair._source.system.hp = 2;
    Hooks.fire('preUpdateActor', pair, { system: { hp: 8 } }, c, 'gm1');
    Hooks.fire('updateActor', pair, { system: { hp: 3 } }, b, 'gm1');
    pair._source.system.hp = 3;
    Hooks.fire('updateActor', pair, { system: { hp: 4 } }, {}, 'p1');
    Hooks.fire('updateActor', pair, { system: { hp: 5 } }, { foundryMcpChange: 'set-in-another-tab' }, 'gm1');
    Hooks.fire('updateActor', pair, { system: { hp: 8 } }, c, 'gm1');
    const rows = payload(await callTool('foundry_changes', { since: overlap })).entries.map((entry) => entry.changes[0]);
    assert.deepEqual(rows, [
      { path: 'system.hp', value: 2, before: 1 },
      { path: 'system.hp', value: 3, before: 1 },
      { path: 'system.hp', value: 4 },
      { path: 'system.hp', value: 5 },
      { path: 'system.hp', value: 8, before: 2 },
    ]);
    assert.equal(handlers.updateActor.length, 1, 'the hooks are installed once');
  });

  await check('the change buffer is bounded by size as well as count, and eval tells evicted changes from cut ones', async () => {
    await evalCode('return 0;'); // takes up the previous check's changes
    // One update with 400 changed fields keeps its first 100, each value cut to 2000 characters.
    const wide = { documentName: 'Actor', uuid: 'Actor.w1', name: 'Wide', parent: null, _source: {} };
    const fields = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${i}`, 'x'.repeat(5000)]));
    Hooks.fire('updateActor', wide, { flags: fields }, {}, 'gm1');
    // Called directly: the tracker's code is an ordinary function, as it runs in the page.
    const [entry] = page.queryChanges({ uuid: 'Actor.w1' }).entries;
    assert.equal(entry.changes.length, 100);
    assert.match(entry.morePaths, /first 100/);
    assert.ok(JSON.stringify(entry).length < 250_000, `one entry keeps ${JSON.stringify(entry).length} characters`);
    // Big entries push out old ones before 500 are reached.
    const evictedBefore = page.queryChanges({}).evicted;
    for (let i = 0; i < 30; i++) Hooks.fire('updateActor', wide, { flags: fields }, {}, 'gm1');
    const after = page.queryChanges({ limit: 1 });
    assert.ok(after.evicted - evictedBefore >= 10, `evicted ${after.evicted - evictedBefore}`);
    assert.ok(page.queryChanges({ uuid: 'Actor.w1' }).matched < 31, 'not all thirty-one big entries are kept');
    // 520 small changes in one call: 500 kept, 100 listed, 400 cut from the reply and 20 no longer held.
    await evalCode('return 0;');
    const flood = await evalCode(`for (let i = 0; i < 520; i++) Hooks.fire('updateActor', globalThis.testHero, { system: { hp: i } }, {}, 'gm1'); return 1;`);
    assert.equal(flood.changes.length, 100);
    assert.equal(flood.changesOmitted, 400);
    assert.equal(flood.changesEvicted, 20);
  });

  await check('a tracker left by an older hub is replaced without a reload', async () => {
    const KEY = Symbol.for('foundry-mcp.changes');
    const current = globalThis[KEY];
    // A 0.6 tracker: no version, no hook ids, and a hook that keeps pushing into its own buffer.
    const old = { seq: current.seq, entries: [], before: new WeakMap() };
    const oldHook = Hooks.on('updateActor', () => old.entries.push({ seq: ++old.seq }));
    globalThis[KEY] = old;
    const installed = page.installChanges();
    assert.equal(installed.seq, current.seq, 'its numbering continues');
    assert.equal(globalThis[KEY].version, 12);
    // A tracker that kept its hook ids has them removed (here: the one this test replaced).
    for (const [name, id] of current.hookIds) Hooks.off(name, id);
    Hooks.fire('updateActor', globalThis.testHero, { system: { hp: 77 } }, {}, 'gm1');
    assert.equal(page.queryChanges({ since: installed.seq }).matched, 1, 'each change is recorded once');
    assert.equal(old.entries.length, 0, 'the 0.6 hook, which cannot be removed, keeps nothing');
    Hooks.off('updateActor', oldHook);
    // A current tracker is left as it is.
    assert.equal(page.installChanges().seq, globalThis[KEY].seq);
  });

  await check('evaluations that overlap never list the same change twice', async () => {
    await evalCode('return 0;'); // takes up the previous check's changes
    const slow = evalCode(`
      await new Promise((resolve) => (globalThis.releaseSlow = resolve));
      return 'slow';`);
    while (!globalThis.releaseSlow) await new Promise((resolve) => setTimeout(resolve, 10));
    const fast = await evalCode(`Hooks.fire('updateActor', globalThis.testHero, { system: { hp: 7 } }, {}, 'gm1'); return 'fast';`);
    globalThis.releaseSlow();
    const late = await slow;
    assert.deepEqual(fast.changes?.map((change) => change.changes[0].value), [7]);
    assert.equal(late.changes, undefined, 'the call that finished later does not list it again');
  });

  await check('a tab clock that runs behind still credits a change to its call, and no change is credited twice', async () => {
    const fire = `
      const hero = globalThis.testHero;
      const realNow = Date.now;
      Date.now = () => realNow() - 200; // a coarse or lagging browser clock
      try { Hooks.fire('updateActor', hero, { system: { hp: ARG } }, {}, 'gm1'); } finally { Date.now = realNow; }
      return 'fired';`;
    await evalCode('return 0;'); // takes up the previous check's changes, made within the slack just before
    const first = await evalCode(fire.replace('ARG', '3'));
    assert.deepEqual(first.changes?.map((change) => change.changes[0].value), [3]);
    const second = await evalCode(fire.replace('ARG', '2'));
    assert.deepEqual(second.changes?.map((change) => change.changes[0].value), [2], 'the first call\'s change is not repeated');
    assert.equal((await evalCode('return 0;')).changes, undefined, 'a call that changes nothing lists nothing');
  });

  await check('dice can be seeded and forced, and Foundry\'s own rolling comes back afterwards', async () => {
    // Foundry 14's DiceTerm face mapping, and a stand-in for its Mersenne Twister.
    class DiceTerm {
      constructor(faces) {
        this.faces = faces;
        this.minValue = 1;
      }
      mapRandomFace(randomUniform) {
        return this.minValue - 1 + Math.ceil((1 - randomUniform) * this.faces);
      }
      randomFace() {
        return this.mapRandomFace(CONFIG.Dice.randomUniform());
      }
    }
    class MersenneTwister {
      constructor(seed) {
        this.state = seed % 2147483647 || 1;
      }
      random() {
        this.state = (this.state * 48271) % 2147483647;
        return (this.state - 1) / 2147483646;
      }
    }
    const ownRandom = () => Math.random();
    const ownHandler = (term) => term.mapRandomFace(Math.random());
    const ownMap = DiceTerm.prototype.mapRandomFace;
    globalThis.CONFIG = { Dice: { randomUniform: ownRandom, fulfillment: { methods: { mersenne: { handler: ownHandler } } } } };
    foundry.dice = { terms: { DiceTerm }, MersenneTwister };
    const d20s = () => Array.from({ length: 8 }, () => new DiceTerm(20).randomFace());
    const dice = async (args) => payload(await callTool('foundry_dice', args)).result;

    assert.deepEqual(await dice({}), { seed: null, queued: [], forced: 0, active: false });
    assert.equal((await dice({ seed: 42 })).seed, 42);
    const first = d20s();
    await dice({ seed: 42 });
    assert.deepEqual(d20s(), first, 'the same seed gives the same rolls');
    await dice({ seed: 42 });
    assert.deepEqual(Array.from({ length: 8 }, () => CONFIG.Dice.fulfillment.methods.mersenne.handler(new DiceTerm(20))), first, 'the Mersenne fulfillment method is seeded too');

    const queued = await dice({ next: [{ faces: 20, result: 20 }, { result: 3 }, { result: 9 }] });
    assert.equal(queued.queued.length, 3);
    assert.equal(new DiceTerm(6).randomFace(), 3, 'an entry without faces is used by the first die it fits');
    assert.ok(new DiceTerm(4).randomFace() <= 4, 'a d20 entry and a 9 do not fit a d4');
    assert.equal(new DiceTerm(20).randomFace(), 20);
    const state = await dice({});
    assert.equal(state.forced, 2);
    assert.deepEqual(state.queued, [{ result: 9 }]);
    assert.deepEqual((await dice({ clear: true })).queued, []);

    assert.deepEqual(await dice({ seed: null }), { seed: null, queued: [], forced: 2, active: false });
    assert.equal(CONFIG.Dice.randomUniform, ownRandom);
    assert.equal(CONFIG.Dice.fulfillment.methods.mersenne.handler, ownHandler);
    assert.equal(DiceTerm.prototype.mapRandomFace, ownMap);

    // Another module wraps the random source and the Mersenne handler while dice control is on. Its wrappers stay,
    // through a reseed too, and once control is off they roll with Foundry's own random source again.
    const mersenne = CONFIG.Dice.fulfillment.methods.mersenne;
    await dice({ seed: 7 });
    const ours = CONFIG.Dice.randomUniform;
    const wrapped = function (...rest) { return ours.apply(this, rest); };
    const ourHandler = mersenne.handler;
    const wrappedHandler = (term) => ourHandler(term);
    CONFIG.Dice.randomUniform = wrapped;
    mersenne.handler = wrappedHandler;
    await dice({ seed: 8 });
    assert.notEqual(CONFIG.Dice.randomUniform, wrapped, 'reseeding puts a fresh wrapper on top, without calling theirs to look');
    assert.equal((await dice({ seed: null })).active, false);
    assert.equal(CONFIG.Dice.randomUniform, wrapped, 'their wrapper is on top again, still in the chain');
    assert.equal(mersenne.handler, wrappedHandler);
    let ownRolls = 0;
    const realRandom = Math.random;
    Math.random = () => (ownRolls++, 0.5);
    try {
      CONFIG.Dice.randomUniform();
      mersenne.handler(new DiceTerm(20));
    } finally {
      Math.random = realRandom;
    }
    assert.equal(ownRolls, 2, 'the wrapped functions pass rolls to Foundry\'s own once control is off');
    CONFIG.Dice.randomUniform = ownRandom;
    mersenne.handler = ownHandler;

    // Asking for the state changes nothing, even once the queue has been used up.
    await dice({ next: [{ result: 4 }] });
    assert.equal(new DiceTerm(6).randomFace(), 4);
    assert.deepEqual(await dice({}), { seed: null, queued: [], forced: 1, active: false });
    assert.equal((await dice({})).forced, 1, 'a report does not reset the count');
    await dice({ clear: true });
    assert.equal(DiceTerm.prototype.mapRandomFace, ownMap);
    const refused = await mcp('tools/call', { name: 'foundry_dice', arguments: { seed: -1 } });
    assert.ok(refused.error || refused.result?.isError, 'a negative seed is refused');
    assert.equal(CONFIG.Dice.randomUniform, ownRandom);
  });

  await check('dice control survives a cleared seed, keeps other modules\' wrappers in the chain, and caps its queue', async () => {
    const { DiceTerm, MersenneTwister } = { DiceTerm: foundry.dice.terms.DiceTerm, MersenneTwister: foundry.dice.MersenneTwister };
    const mersenne = CONFIG.Dice.fulfillment.methods.mersenne;
    const ownRandom = CONFIG.Dice.randomUniform;
    const ownHandler = mersenne.handler;
    const dice = async (args) => payload(await callTool('foundry_dice', args)).result;
    const seeded = (seed) => {
      const twister = new MersenneTwister(seed);
      return [twister.random(), twister.random()];
    };

    // A seed cleared while results were still queued, then set again, is used again.
    await dice({ next: [{ faces: 20, result: 20 }] });
    await dice({ seed: 5 });
    assert.equal((await dice({ seed: null })).active, true, 'the queued result keeps control on');
    assert.equal(CONFIG.Dice.randomUniform, ownRandom, 'the random source is put back while only the queue is in use');
    await dice({ seed: 5 });
    assert.deepEqual([CONFIG.Dice.randomUniform(), mersenne.handler({ mapRandomFace: (value) => value })], seeded(5));
    await dice({ seed: null, clear: true });
    assert.equal(CONFIG.Dice.randomUniform, ownRandom);
    assert.equal(mersenne.handler, ownHandler);

    // A module that wraps the random source while only the queue is in use stays in the chain through a seed and a reset.
    await dice({ next: [{ result: 2 }] });
    let theirCalls = 0;
    const theirs = function (...rest) {
      theirCalls += 1;
      return ownRandom.apply(this, rest);
    };
    CONFIG.Dice.randomUniform = theirs;
    await dice({ seed: 3 });
    assert.equal(CONFIG.Dice.randomUniform(), seeded(3)[0]);
    await dice({ seed: null, clear: true });
    assert.equal(CONFIG.Dice.randomUniform, theirs, 'their wrapper is put back, not lost');
    CONFIG.Dice.randomUniform();
    assert.equal(theirCalls, 1);
    CONFIG.Dice.randomUniform = ownRandom;

    // Something that replaces ours outright, instead of wrapping it, is noticed when the seed is set again.
    await dice({ seed: 4 });
    CONFIG.Dice.randomUniform = ownRandom;
    await dice({ seed: 4 });
    assert.equal(CONFIG.Dice.randomUniform(), seeded(4)[0]);
    await dice({ seed: null });
    assert.equal(CONFIG.Dice.randomUniform, ownRandom);

    // A module that hands ours only some dice looks, to the probe, as if it had replaced ours. A fresh wrapper goes on
    // top, and once control is off nothing ends up calling itself.
    await dice({ seed: 6 });
    const ourHandler = mersenne.handler;
    const picky = function (term, ...rest) {
      return term.faces > 2 ? ourHandler.call(this, term, ...rest) : ownHandler.call(this, term, ...rest);
    };
    mersenne.handler = picky;
    await dice({ seed: 6 });
    assert.equal(mersenne.handler(new DiceTerm(20)), new DiceTerm(20).mapRandomFace(seeded(6)[0]));
    await dice({ seed: null });
    assert.equal(mersenne.handler, picky);
    const free = mersenne.handler(new DiceTerm(20));
    assert.ok(free >= 1 && free <= 20, 'rolls normally, without calling itself');
    mersenne.handler = ownHandler;

    // At most 200 results wait in the queue; a request that would go over changes nothing.
    assert.equal((await dice({ next: Array.from({ length: 200 }, () => ({ result: 1 })) })).queued.length, 200);
    const over = await callTool('foundry_dice', { next: [{ result: 1 }] });
    assert.equal(over.isError, true);
    assert.match(payload(over).error.message, /At most 200/);
    assert.equal((await dice({})).queued.length, 200);
    assert.equal((await dice({ clear: true, next: [{ result: 1 }] })).queued.length, 1, 'clearing makes room in the same call');
    await dice({ clear: true });
    assert.equal(DiceTerm.prototype.mapRandomFace.name, 'mapRandomFace');
  });

  // ------------------------------------------------ previews, undo, scenes and screenshots
  // A document as far as foundry_update needs one: source data, a copy that validates changes, and update().
  const merge = (target, change) => {
    for (const [key, value] of Object.entries(change)) {
      if (value instanceof ForcedDeletion) delete target[key];
      else if (value instanceof ForcedReplacement) target[key] = structuredClone(value.value);
      else if (value && typeof value === 'object' && !Array.isArray(value)) merge((target[key] = own(target, key) && target[key] !== null && typeof target[key] === 'object' ? target[key] : {}), value);
      else target[key] = value;
    }
  };
  const validate = (change) => {
    if (change.config?.dim !== undefined && typeof change.config.dim !== 'number') throw new Error('AmbientLight validation errors: config.dim: must be a number');
  };
  const torch = {
    documentName: 'AmbientLight', uuid: 'Scene.s1.AmbientLight.l1', name: 'Torch',
    _source: { x: 300, y: 300, elevation: 0, levels: ['L0'], hidden: false, config: { dim: 20, bright: 10, darkness: { min: 0, max: 1 }, animation: { type: 'torch' } }, flags: {} },
    clone() {
      const copy = { _source: structuredClone(this._source), updateSource: (change) => (validate(change), merge(copy._source, change)) };
      return copy;
    },
    // Like Foundry: resolves to the document, or to nothing when a hook refused the update.
    async update(change, options = {}) {
      validate(change);
      if (this.slow) await sleep(this.slow);
      if (this.veto) return undefined;
      this.prepare?.(change); // the system adding to the change while preparing it, as dnd5e does
      merge(this._source, change);
      this.tamper?.(this._source); // a module hook changing what is saved
      Hooks.fire('updateAmbientLight', this, change, options, 'gm1');
      return this;
    },
  };
  const upper = { documentName: 'AmbientLight', uuid: 'Scene.s1.AmbientLight.l2', name: 'Lantern', _source: { x: 900, y: 900, elevation: 12, levels: [], hidden: false, config: { dim: 15, bright: 5, darkness: { min: 0, max: 0.5 } } } };
  const rogue = {
    documentName: 'Token', uuid: 'Scene.s1.Token.t1', name: 'Rogue',
    _source: { x: 200, y: 200, width: 1, height: 1, level: 'L0', elevation: 0, hidden: false, sight: { enabled: true, range: 0, angle: 360, visionMode: 'basic' }, detectionModes: [], light: { dim: 0, bright: 0 } },
    actor: { system: { attributes: { senses: { darkvision: 0 } } }, testUserPermission: () => false },
  };
  const listOf = (...items) => Object.assign(items, { size: items.length });
  const crypt = {
    documentName: 'Scene', uuid: 'Scene.s1', name: 'Crypt', active: true, grid: { size: 100, distance: 5, units: 'ft' },
    _source: { tokenVision: true, fog: { exploration: true }, environment: { darknessLevel: 0.8, darknessLock: false, globalLight: { enabled: false, darkness: { min: 0, max: 1 } } } },
    levels: [{ id: 'L0', name: 'Ground', _source: { elevation: { bottom: 0, top: 10 } } }, { id: 'L1', name: 'Upper', _source: { elevation: { bottom: 10, top: 20 } } }],
    lights: listOf(torch, upper), tokens: listOf(rogue), walls: listOf({}, {}, {}), regions: listOf(), tiles: listOf(),
  };
  rogue.parent = crypt;
  const stranger = { ...rogue, uuid: 'Scene.s2.Token.t9', name: 'Stranger', parent: { documentName: 'Scene', uuid: 'Scene.s2' } };
  globalThis.foundryMcpSettleMs = 60; // how long an edit keeps watching after its save; a second in Foundry
  CONST.ALL_DOCUMENT_TYPES.push('AmbientLight'); // as in Foundry, so the edit's watch sees the light's own saves
  const lookUp = globalThis.fromUuid;
  globalThis.fromUuid = async (uuid) => ({ 'Scene.s1': crypt, 'Scene.s1.AmbientLight.l1': torch, 'Scene.s1.Token.t1': rogue, 'Scene.s2.Token.t9': stranger })[uuid] ?? lookUp(uuid);

  await check('foundry_update previews a change, applies it only over the values it was shown, and foundry_undo reverses it', async () => {
    const update = async (args) => callTool('foundry_update', { uuid: torch.uuid, ...args });
    const change = { set: { 'config.dim': 30, 'flags.mod.note': 'lit' } };
    const preview = payload(await update(change)).result;
    assert.deepEqual([preview.valid, preview.current, preview.exists, preview.proposed], [true, { 'config.dim': 20, 'flags.mod.note': null }, { 'config.dim': true, 'flags.mod.note': false }, { 'config.dim': 30, 'flags.mod.note': 'lit' }]);
    assert.equal(typeof preview.expected, 'string');
    assert.equal(torch._source.config.dim, 20, 'a preview changes nothing');
    const invalid = payload(await update({ set: { 'config.dim': 'bright' } })).result;
    assert.equal(invalid.valid, false);
    assert.match(invalid.error, /must be a number/);
    assert.match((await update({ ...change, apply: true })).content[0].text, /needs `expected`/);
    assert.match((await update({ set: { _id: 'x' } })).content[0].text, /cannot be changed/);
    assert.match((await update({ set: { 'config.dim': 1, config: {} } })).content[0].text, /config.{1,3} and .{1,3}config.dim.{1,3} overlap/);
    assert.match((await update({ set: { 'config.dim': 1 }, remove: ['config.dim'] })).content[0].text, /both set and removed/);
    // A fingerprint from a preview of another change, or one made up, is refused: every affected path must be covered.
    assert.match((await update({ set: { 'config.dim': 30, hidden: true }, apply: true, expected: preview.expected })).content[0].text, /different change/);
    assert.match((await update({ set: { 'config.dim': 5, 'flags.mod.note': 'lit' }, apply: true, expected: preview.expected })).content[0].text, /different change/, 'the same paths with another value');
    // A removal is not the same change as setting the text that once stood for one.
    const removal = payload(await update({ remove: ['flags.mod.note'] })).result;
    assert.match((await update({ set: { 'flags.mod.note': '(removed)' }, apply: true, expected: removal.expected })).content[0].text, /different change/);
    // A sibling that sorts between a parent and its child does not hide the overlap.
    assert.match((await update({ set: { 'config.dim': 1, 'config-x': 1, config: {} } })).content[0].text, /overlap/);
    // Writing inside a value that is not an object would replace it.
    assert.match((await update({ set: { 'config.dim.inner': 1 } })).content[0].text, /holds a value, not an object/);
    // Foundry's older replacement syntax would act on another path than the one recorded.
    assert.match((await update({ set: { 'flags.==mod': { a: 1 } } })).content[0].text, /cannot be changed/);
    assert.match((await update({ ...change, apply: true, expected: '[]' })).content[0].text, /different change/);
    assert.match((await update({ ...change, apply: true, expected: preview.expected, expectedWorld: 'elsewhere' })).content[0].text, /expected world "elsewhere"/);
    assert.equal(torch._source.config.dim, 20);

    const applied = payload(await update({ ...change, apply: true, expected: preview.expected })).result;
    assert.equal(applied.applied, true);
    assert.equal(typeof applied.editId, 'number');
    assert.equal(applied.record, undefined, 'the undo record stays in the hub');
    assert.deepEqual(applied.after, { 'config.dim': 30, 'flags.mod.note': 'lit' });
    assert.equal(torch._source.flags.mod.note, 'lit');
    // Applying again with the first preview's fingerprint: the document has changed since.
    const stale = payload(await update({ ...change, apply: true, expected: preview.expected })).result;
    assert.equal(stale.applied, false);
    assert.deepEqual(stale.conflicts, [{ path: 'config.dim', expected: 20, now: 30 }, { path: 'flags.mod.note', expected: '(absent)', now: 'lit' }]);
    // A path that holds null is not the same as one that is absent.
    torch._source.flags.mod.empty = null;
    const absent = payload(await update({ set: { 'flags.mod.extra': 1 } })).result;
    torch._source.flags.mod.extra = null;
    assert.equal(payload(await update({ set: { 'flags.mod.extra': 1 }, apply: true, expected: absent.expected })).result.applied, false);
    delete torch._source.flags.mod.extra;
    delete torch._source.flags.mod.empty;

    // Someone changes the light after the edit: undo refuses rather than overwrite them.
    torch._source.config.dim = 45;
    const blocked = payload(await callTool('foundry_undo', {})).result;
    assert.equal(blocked.undone, false);
    assert.deepEqual(blocked.conflicts, [{ path: 'config.dim', expected: 30, now: 45 }]);
    assert.equal(torch._source.config.dim, 45);
    torch._source.config.dim = 30;
    const undone = payload(await callTool('foundry_undo', { editId: applied.editId })).result;
    assert.equal(undone.undone, true);
    assert.equal(torch._source.config.dim, 20);
    assert.deepEqual(torch._source.flags, {}, 'a path that did not exist is removed again, with the object the edit made for it');
    assert.match((await callTool('foundry_undo', { editId: applied.editId })).content[0].text, /already been undone/);
    const { edits } = JSON.parse((await callTool('foundry_undo', { list: true })).content[0].text);
    assert.deepEqual(edits.map((edit) => [edit.id, edit.uuid, edit.undone, edit.paths]), [[applied.editId, torch.uuid, true, ['config.dim', 'flags.mod.note']]]);

    // Setting an object merges it in; undoing puts the earlier object back whole, without the keys the edit added.
    const merged = payload(await update({ set: { 'config.animation': { speed: 5 } } })).result;
    const objectEdit = payload(await update({ set: { 'config.animation': { speed: 5 } }, apply: true, expected: merged.expected })).result;
    assert.deepEqual(torch._source.config.animation, { type: 'torch', speed: 5 });
    assert.equal(payload(await callTool('foundry_undo', { editId: objectEdit.editId })).result.undone, true);
    assert.deepEqual(torch._source.config.animation, { type: 'torch' });

    // A hook that changes what an undo saves: the edit is kept as not undone.
    const tamperPreview = payload(await update({ set: { 'config.bright': 11 } })).result;
    const tamperEdit = payload(await update({ set: { 'config.bright': 11 }, apply: true, expected: tamperPreview.expected })).result;
    torch.tamper = (source) => (source.config.bright = 99);
    const tampered = payload(await callTool('foundry_undo', { editId: tamperEdit.editId })).result;
    torch.tamper = null;
    assert.deepEqual([tampered.undone, tampered.notRestored], [false, ['config.bright']]);
    assert.equal(JSON.parse((await callTool('foundry_undo', { list: true })).content[0].text).edits.find((edit) => edit.id === tamperEdit.editId).undone, false);
    torch._source.config.bright = 10;

    // Two new keys given in reverse order: undo still removes the object the edit made for them.
    const pairPreview = payload(await update({ set: { 'flags.pair.b': 1, 'flags.pair.a': 2 } })).result;
    const pairEdit = payload(await update({ set: { 'flags.pair.b': 1, 'flags.pair.a': 2 }, apply: true, expected: pairPreview.expected })).result;
    assert.equal(payload(await callTool('foundry_undo', { editId: pairEdit.editId })).result.undone, true);
    assert.deepEqual(torch._source.flags, {});

    // After an edit removed a key from an object, someone replaced the object with a value: undo refuses.
    torch._source.flags.kit = { lamp: 'oil', spare: 1 };
    const trimPreview = payload(await update({ remove: ['flags.kit.spare'] })).result;
    const trimEdit = payload(await update({ remove: ['flags.kit.spare'], apply: true, expected: trimPreview.expected })).result;
    torch._source.flags.kit = 'sold';
    const blockedTrim = payload(await callTool('foundry_undo', { editId: trimEdit.editId })).result;
    assert.equal(blockedTrim.undone, false);
    assert.deepEqual(blockedTrim.conflicts, [{ path: 'flags.kit', expected: '(object)', now: '(value)' }]);
    assert.equal(torch._source.flags.kit, 'sold');
    delete torch._source.flags.kit;
    // Also when a module made it a value as the edit was saved, and it has changed again since.
    torch._source.flags.kit = { lamp: 'oil', spare: 1 };
    const hookPreview = payload(await update({ remove: ['flags.kit.spare'] })).result;
    torch.tamper = (source) => (source.flags.kit = 'traded');
    const hookEdit = payload(await update({ remove: ['flags.kit.spare'], apply: true, expected: hookPreview.expected })).result;
    torch.tamper = null;
    torch._source.flags.kit = 'traded again';
    assert.equal(payload(await callTool('foundry_undo', { editId: hookEdit.editId })).result.undone, false, 'undo never writes through a value');
    assert.equal(torch._source.flags.kit, 'traded again');
    delete torch._source.flags.kit;

    // Setting one new key and removing an absent sibling: undo removes the object it made.
    const mixPreview = payload(await update({ set: { 'flags.mix.a': 1 }, remove: ['flags.mix.b'] })).result;
    const mixEdit = payload(await update({ set: { 'flags.mix.a': 1 }, remove: ['flags.mix.b'], apply: true, expected: mixPreview.expected })).result;
    assert.equal(payload(await callTool('foundry_undo', { editId: mixEdit.editId })).result.undone, true);
    assert.deepEqual(torch._source.flags, {});

    // A call given up on before the save changes nothing, whether waiting for the document or for the lock.
    const lateArgs = { uuid: torch.uuid, set: { 'config.dim': 3 }, apply: true, expected: payload(await update({ set: { 'config.dim': 3 } })).result.expected };
    assert.match((await page.updateDocument(lateArgs, AbortSignal.abort())).note, /given up on/);
    assert.equal(torch._source.config.dim, 20);

    // The system changes more than was asked as part of the save (as dnd5e resets death saves when hit points rise
    // from 0): those changes are recorded and listed, and undo puts them back too.
    torch._source.flags.saves = { success: 2, failure: 1 };
    const healPreview = payload(await update({ set: { 'config.dim': 9 } })).result;
    torch.prepare = (change) => ((change.flags ??= {}).saves = { success: 0, failure: 0 });
    // Meanwhile a separate save by someone else lands while this one is under way: it is not part of this edit.
    torch.slow = 100;
    setTimeout(() => (torch._source.flags.independent = true), 30);
    const heal = payload(await update({ set: { 'config.dim': 9 }, apply: true, expected: healPreview.expected })).result;
    torch.prepare = null;
    torch.slow = 0;
    assert.deepEqual(heal.alsoChanged, ['flags.saves.failure', 'flags.saves.success']);
    assert.equal(payload(await callTool('foundry_undo', { editId: heal.editId })).result.undone, true);
    assert.deepEqual([torch._source.config.dim, torch._source.flags.saves], [20, { success: 2, failure: 1 }]);
    assert.equal(torch._source.flags.independent, true, 'the other save is left alone');
    delete torch._source.flags.saves;
    delete torch._source.flags.independent;

    // Merging into an object while someone else saves a sibling inside it: undo puts back only what this edit set.
    torch._source.flags.profile = { mode: 'a', label: 'x' };
    const mergePreview = payload(await update({ set: { 'flags.profile': { mode: 'b' } } })).result;
    torch.slow = 100;
    setTimeout(() => (torch._source.flags.profile.label = 'y'), 30);
    const merged2 = payload(await update({ set: { 'flags.profile': { mode: 'b' } }, apply: true, expected: mergePreview.expected })).result;
    torch.slow = 0;
    assert.equal(payload(await callTool('foundry_undo', { editId: merged2.editId })).result.undone, true);
    assert.deepEqual(torch._source.flags.profile, { mode: 'a', label: 'y' }, 'the other save to label stands');

    // A module replaces the whole object while the edit is prepared, dropping a key: undo puts the object back whole.
    torch._source.flags.profile = { mode: 'a', preset: 'night' };
    const reshapePreview = payload(await update({ set: { 'flags.profile.mode': 'b' } })).result;
    torch.prepare = (change) => (change.flags.profile = new ForcedReplacement({ mode: 'b' }));
    const reshaped = payload(await update({ set: { 'flags.profile.mode': 'b' }, apply: true, expected: reshapePreview.expected })).result;
    torch.prepare = null;
    assert.deepEqual(torch._source.flags.profile, { mode: 'b' });
    assert.equal(payload(await callTool('foundry_undo', { editId: reshaped.editId })).result.undone, true);
    assert.deepEqual(torch._source.flags.profile, { mode: 'a', preset: 'night' });
    // And one that sets up an object that was null: undo puts the null back.
    torch._source.flags.config = null;
    const initPreview = payload(await update({ set: { 'flags.profile.mode': 'c' } })).result;
    torch.prepare = (change) => (change.flags.config = {});
    const inited = payload(await update({ set: { 'flags.profile.mode': 'c' }, apply: true, expected: initPreview.expected })).result;
    torch.prepare = null;
    assert.deepEqual(inited.alsoChanged, ['flags.config']);
    assert.equal(payload(await callTool('foundry_undo', { editId: inited.editId })).result.undone, true);
    assert.deepEqual([torch._source.flags.config, torch._source.flags.profile.mode], [null, 'a']);
    delete torch._source.flags.config;
    delete torch._source.flags.profile;

    // A nullable object being set up (as dnd5e's group restSettings can be): undo puts the null back, not an empty object.
    torch._source.flags.rest = null;
    const restPreview = payload(await update({ set: { 'flags.rest': { short: 1 } } })).result;
    const rested = payload(await update({ set: { 'flags.rest': { short: 1 } }, apply: true, expected: restPreview.expected })).result;
    assert.equal(payload(await callTool('foundry_undo', { editId: rested.editId })).result.undone, true);
    assert.equal(torch._source.flags.rest, null);
    delete torch._source.flags.rest;

    // The system also changes a linked document as the edit is saved (dnd5e removes a downed effect on healing):
    // undo cannot put that back, and both the apply and the undo say so.
    const effect = { documentName: 'ActiveEffect', uuid: torch.uuid + '.ActiveEffect.down', name: 'Unconscious' };
    torch.prepare = () => Hooks.fire('deleteActiveEffect', effect, {}, 'gm1');
    const downPreview = payload(await update({ set: { 'config.dim': 8 } })).result;
    const healed = payload(await update({ set: { 'config.dim': 8 }, apply: true, expected: downPreview.expected })).result;
    torch.prepare = null;
    assert.deepEqual(healed.linkedChanged, [{ action: 'delete', documentName: 'ActiveEffect', uuid: effect.uuid, name: 'Unconscious' }]);
    const healUndo = payload(await callTool('foundry_undo', { editId: healed.editId })).result;
    assert.equal(healUndo.undone, true);
    assert.match(healUndo.linkedNote, /does not restore/);
    assert.equal(healUndo.notRestoredElsewhere[0].uuid, effect.uuid);

    // A later save of the system's own, to a sibling under the same owner, shortly after the edit's save (dnd5e clears
    // a favorite when an item's quantity drops): reported with the paths it touched.
    const sibling = { documentName: 'Item', uuid: torch.uuid + '.Item.pack', name: 'Pack' };
    torch.prepare = () => setTimeout(() => Hooks.fire('updateItem', sibling, { system: { favorite: false } }, {}, 'gm1'), 20);
    const favPreview = payload(await update({ set: { 'config.dim': 7 } })).result;
    const fav = payload(await update({ set: { 'config.dim': 7 }, apply: true, expected: favPreview.expected })).result;
    torch.prepare = null;
    assert.deepEqual(fav.linkedChanged, [{ action: 'update', documentName: 'Item', uuid: sibling.uuid, name: 'Pack', paths: ['system.favorite'] }]);
    assert.equal(payload(await callTool('foundry_undo', { editId: fav.editId })).result.notRestoredElsewhere[0].uuid, sibling.uuid);

    // The system saves the edited document itself again, separately, right after (dnd5e clears a favorite on the actor):
    // reported, with the paths, and not taken for part of the edit.
    torch.prepare = () => setTimeout(() => Hooks.fire('updateAmbientLight', torch, { flags: { favorites: [] } }, {}, 'gm1'), 20);
    const selfPreview = payload(await update({ set: { 'config.dim': 13 } })).result;
    const selfEdit = payload(await update({ set: { 'config.dim': 13 }, apply: true, expected: selfPreview.expected })).result;
    torch.prepare = null;
    assert.deepEqual(selfEdit.linkedChanged, [{ action: 'update', documentName: 'AmbientLight', uuid: torch.uuid, name: 'Torch', paths: ['flags.favorites'] }]);
    assert.equal(payload(await callTool('foundry_undo', { editId: selfEdit.editId })).result.notRestoredElsewhere[0].uuid, torch.uuid);

    // Someone else saves the same field during the watch after the save: the edit records its own value, so undo sees
    // the later change and refuses rather than overwrite it.
    torch.prepare = () => setTimeout(() => (torch._source.config.dim = 99), 20);
    const racePreview2 = payload(await update({ set: { 'config.dim': 12 } })).result;
    const raced = payload(await update({ set: { 'config.dim': 12 }, apply: true, expected: racePreview2.expected })).result;
    torch.prepare = null;
    assert.deepEqual(raced.after, { 'config.dim': 12 }, 'the value this edit saved, not the later one');
    const racedUndo = payload(await callTool('foundry_undo', { editId: raced.editId })).result;
    assert.deepEqual([racedUndo.undone, torch._source.config.dim], [false, 99]);
    torch._source.config.dim = 20;

    // The system removes an embedded effect a moment after the save has returned: the apply says undo covers this
    // document only, and the undo names the effect that is gone.
    torch.collections = { effects: new Map([['down', { name: 'Unconscious' }]]) };
    const latePreview = payload(await update({ set: { 'config.dim': 6 } })).result;
    const lateHeal = payload(await update({ set: { 'config.dim': 6 }, apply: true, expected: latePreview.expected })).result;
    assert.match(lateHeal.undoScope, /reported by foundry_undo, not restored/);
    torch.collections.effects.delete('down'); // later, outside the save
    const lateUndo = payload(await callTool('foundry_undo', { editId: lateHeal.editId })).result;
    assert.equal(lateUndo.undone, true);
    assert.deepEqual(lateUndo.missingSinceEdit, [torch.uuid + '.effects.down']);
    assert.match(lateUndo.missingNote, /does not recreate/);
    torch.collections.effects.set('fresh', {});
    const addPreview = payload(await update({ set: { 'config.dim': 4 } })).result;
    const addEdit = payload(await update({ set: { 'config.dim': 4 }, apply: true, expected: addPreview.expected })).result;
    torch.collections.effects.set('later', {});
    const addUndo = payload(await callTool('foundry_undo', { editId: addEdit.editId })).result;
    assert.deepEqual(addUndo.addedSinceEdit, [torch.uuid + '.effects.later']);
    delete torch.collections;

    // A module replaced the object holding the path with a value as the edit was saved: it is reported as not undoable.
    torch._source.flags.kit = { lamp: 'oil' };
    const swapPreview = payload(await update({ set: { 'flags.kit.lamp': 'gas' } })).result;
    torch.tamper = (source) => (source.flags.kit = 'sold');
    const swapped = payload(await update({ set: { 'flags.kit.lamp': 'gas' }, apply: true, expected: swapPreview.expected })).result;
    torch.tamper = null;
    assert.deepEqual([swapped.applied, swapped.editId], [true, undefined]);
    assert.match(swapped.undoable, /replaced flags.kit with a value/);
    delete torch._source.flags.kit;

    // An edit made flags.review.nested.leaf; someone added flags.review.keep since. Undo keeps that and leaves no empty object.
    const nestPreview = payload(await update({ set: { 'flags.review.nested.leaf': 1 } })).result;
    const nestEdit = payload(await update({ set: { 'flags.review.nested.leaf': 1 }, apply: true, expected: nestPreview.expected })).result;
    torch._source.flags.review.keep = 1;
    torch._source.flags.review.overrides = {}; // someone's deliberately empty object: theirs, so it stays
    assert.equal(payload(await callTool('foundry_undo', { editId: nestEdit.editId })).result.undone, true);
    assert.deepEqual(torch._source.flags, { review: { keep: 1, overrides: {} } });
    delete torch._source.flags.review;

    // Something inside an unlinked token's actor: the edit is made, but said to be not undoable.
    torch.parent = { documentName: 'Actor', isToken: true, uuid: 'Scene.s1.Token.t9.Actor.a9', name: 'Goblin' };
    const tokenPreview = payload(await update({ set: { 'config.dim': 14 } })).result;
    const tokenEdit = payload(await update({ set: { 'config.dim': 14 }, apply: true, expected: tokenPreview.expected })).result;
    delete torch.parent;
    assert.deepEqual([tokenEdit.applied, tokenEdit.editId], [true, undefined]);
    assert.match(tokenEdit.undoable, /unlinked token/);
    torch._source.config.dim = 20;

    // The same origin, but another Foundry under a different route prefix: undo refuses inside the page too.
    const routed = await page.undoUpdate({ uuid: torch.uuid, before: { 'config.dim': 1 }, existed: { 'config.dim': true }, after: { 'config.dim': 20 }, exists: { 'config.dim': true }, deployment: 'http://localhost:30000/staging/' });
    assert.deepEqual([routed.undone, torch._source.config.dim], [false, 20]);
    assert.match(routed.note, /a different copy of the world/);

    // A hook that refuses the update: nothing is recorded as applied, and nothing can be undone.
    torch.veto = true;
    const refusedPreview = payload(await update({ set: { 'config.dim': 5 } })).result;
    const refused = payload(await update({ set: { 'config.dim': 5 }, apply: true, expected: refusedPreview.expected })).result;
    torch.veto = false;
    assert.deepEqual([refused.applied, refused.editId], [false, undefined]);
    assert.match(refused.note, /refused/);

    // Two clients apply over the same preview at once: the second waits for the first, then finds it out of date.
    torch.slow = 300;
    const racePreview = payload(await update({ set: { 'config.dim': 7 } })).result;
    const [first, second] = await Promise.all([
      update({ set: { 'config.dim': 7 }, apply: true, expected: racePreview.expected }),
      update({ set: { 'config.dim': 7 }, apply: true, expected: racePreview.expected }),
    ]);
    torch.slow = 0;
    assert.deepEqual([payload(first).result.applied, payload(second).result.applied], [true, false]);
    assert.equal(payload(await callTool('foundry_undo', { editId: payload(first).result.editId })).result.undone, true);
    assert.equal(torch._source.config.dim, 20);

    // An edit too large to keep a record of for undo is refused up front.
    const huge = payload(await update({ set: { 'flags.mod.blob': 'x'.repeat(310_000) } })).result;
    assert.equal(huge.valid, false);
    assert.match(huge.error, /too large/);
  });

  await check('an apply whose reply is lost after the save is recovered by the next foundry_undo', async () => {
    // A longer watch after the save, and the connection drops during it: the change is saved, the reply never comes.
    globalThis.foundryMcpSettleMs = 1500;
    const preview = payload(await callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': 17 } })).result;
    const pending = callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': 17 }, apply: true, expected: preview.expected });
    await until(() => torch._source.config.dim === 17, 'the save');
    moduleSockets.at(-1).close();
    const lost = await pending;
    globalThis.foundryMcpSettleMs = 60;
    assert.equal(lost.isError, true);
    assert.match(lost.content[0].text, /disconnected[\s\S]*foundry_undo picks it up/);
    await sleep(6000); // the module reconnects, same page
    const { recovered, edits } = JSON.parse((await callTool('foundry_undo', { list: true })).content[0].text);
    assert.equal(recovered.length, 1);
    const edit = edits.find((entry) => entry.id === recovered[0]);
    assert.deepEqual([edit.recovered, edit.paths], [true, ['config.dim']]);
    // The settling watch ran out after the drop, so its final record replaced the first; either way undo works.
    assert.equal(payload(await callTool('foundry_undo', { editId: edit.id })).result.undone, true);
    assert.equal(torch._source.config.dim, 20);
  });

  await check('foundry_undo without editId picks the newest edit made in this Foundry, not another route prefix\'s', async () => {
    const edit = async (dim) => {
      const preview = payload(await callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': dim } })).result;
      return payload(await callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': dim }, apply: true, expected: preview.expected })).result;
    };
    const here = await edit(21);
    // The next edit is made in another Foundry under the same address, with the route prefix /staging/.
    foundry.utils.getRoute = () => '/staging/';
    const elsewhere = await edit(22);
    delete foundry.utils.getRoute;
    torch._source.config.dim = 21; // that copy's change is not this one's
    const undone = payload(await callTool('foundry_undo', {})).result;
    assert.deepEqual([undone.editId, undone.undone], [here.editId, true], 'the edit made here, though the other is newer');
    assert.equal(torch._source.config.dim, 20);
    assert.match(payload(await callTool('foundry_undo', { editId: elsewhere.editId })).result.note, /a different copy of the world/);
  });

  await check('an edit is undone only in the Foundry installation it was made in', async () => {
    const preview = payload(await callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': 11 } })).result;
    const edit = payload(await callTool('foundry_update', { uuid: torch.uuid, set: { 'config.dim': 11 }, apply: true, expected: preview.expected })).result;
    // The same world id, served by another installation on this computer, connects in its place.
    moduleSockets.at(-1).close();
    await until(async () => !payload(await callTool('foundry_logs', { limit: 1 })).connected, 'the module to disconnect');
    const other = await rawSocket(PORT, 'http://127.0.0.1:30000');
    assert.equal(other.outcome, 'welcomed');
    const refused = await callTool('foundry_undo', { editId: edit.editId });
    assert.match(refused.content[0].text, /a different copy of the world/);
    other.ws.close();
    await until(async () => payload(await callTool('foundry_logs', { limit: 1 })).connected === false, 'the other copy to go');
    await sleep(6000); // the module reconnects
    assert.equal(payload(await callTool('foundry_undo', { editId: edit.editId })).result.undone, true);
    assert.equal(torch._source.config.dim, 20);
  });

  await check('foundry_scene explains a scene, a token\'s vision and the lights on a level in one call each', async () => {
    const scene = async (args) => payload(await callTool('foundry_scene', { scene: 'Scene.s1', ...args })).result;
    const overview = await scene({});
    assert.deepEqual(overview.levels.map((level) => [level.id, level.tokens, level.lights]), [['L0', 1, 1], ['L1', 0, 1]]);
    assert.deepEqual(overview.lighting.globalLight, { enabled: false, darknessRange: { min: 0, max: 1 }, litNow: false, bright: null });
    assert.equal(overview.counts.walls, 3);
    const vision = await scene({ check: 'vision', token: 'Rogue' });
    assert.equal(vision.token.level.name, 'Ground');
    assert.deepEqual(vision.lightsReachingToken.map((light) => [light.name, light.distance, light.litNow]), [['Torch', 3.5, true]]);
    for (const reason of [/Sight range is 0/, /vision mode is basic/, /No player owns/]) assert.ok(vision.notes.some((note) => reason.test(note)), reason);
    assert.deepEqual((await scene({ check: 'vision', token: 'Scene.s1.Token.t1' })).token.name, 'Rogue');
    const lights = await scene({ check: 'lights', level: 'L1' });
    assert.deepEqual(lights.lights.map((light) => [light.name, light.litNow]), [['Lantern', false]], 'darker than its range: not lit now');
    const missing = await callTool('foundry_scene', { scene: 'Scene.s1', check: 'vision', token: 'Nobody' });
    assert.match(payload(missing).error.message, /No token "Nobody"/);
    const elsewhere = await callTool('foundry_scene', { scene: 'Scene.s1', check: 'vision', token: 'Scene.s2.Token.t9' });
    assert.match(payload(elsewhere).error.message, /on this scene/, 'a token from another scene is not mixed with this scene\'s lighting');
  });

  await check('foundry_screenshot returns the canvas as an image with what it shows', async () => {
    assert.match((await callTool('foundry_screenshot')).content[0].text, /canvas is not ready/);
    const saved = { canvas: globalThis.canvas, document: globalThis.document, PIXI: globalThis.PIXI };
    let drawn = null;
    globalThis.PIXI = { Rectangle: class { constructor(x, y, width, height) { Object.assign(this, { x, y, width, height }); } } };
    globalThis.canvas = {
      ready: true, scene: { name: 'Crypt' }, level: { id: 'L0', name: 'Ground' },
      stage: { pivot: { x: 1200, y: 800 }, scale: { x: 0.5 } },
      app: { stage: {}, renderer: { screen: { width: 2560, height: 1440 }, extract: { canvas: (target, frame) => ({ width: frame.width * 1.5, height: frame.height * 1.5 }) } } },
    };
    globalThis.document = {
      visibilityState: 'visible',
      createElement: () => ({ getContext: () => ({ drawImage: (source, x, y, width, height) => (drawn = [width, height]) }), toDataURL: (type) => `data:${type};base64,${'QUJD'.repeat(500)}` }),
    };
    try {
      const shot = await callTool('foundry_screenshot', { maxWidth: 800 });
      assert.equal(shot.isError, undefined);
      const [text, image] = shot.content;
      assert.deepEqual([image.type, image.mimeType, image.data.length], ['image', 'image/jpeg', 2000]);
      const about = JSON.parse(text.text).result;
      assert.deepEqual([about.scene, about.level.name, about.width, about.height, about.view.scale], ['Crypt', 'Ground', 800, 450, 0.5]);
      assert.deepEqual(drawn, [800, 450]);
    } finally {
      Object.assign(globalThis, saved);
    }
  });

  // -------------------------------------------------------------------- logs
  await check('an error logged after eval returned is found with since=logSeq and marked fromEval', async () => {
    const reply = await evalCode(`setTimeout(() => console.error('late', new Error('late failure')), 100); return 'returned';`);
    assert.equal(reply.result, 'returned');
    assert.deepEqual(reply.logs, []);
    await sleep(400);
    const logs = await getLogs({ since: reply.logSeq });
    assert.equal(logs.entries.length, 1);
    const [entry] = logs.entries;
    assert.equal(entry.text, 'late Error: late failure');
    assert.equal(entry.level, 'error');
    assert.equal(entry.fromEval, true);
    assert.deepEqual(entry.packages, []);
    assert.ok(entry.stack.every((frame) => frame.startsWith('at ')));
    assert.ok(entry.stack.some((frame) => frame.includes('foundry-mcp-eval.js')));
  });

  await check("another module's asynchronous failure is attributed to that module", async () => {
    const reply = await evalCode(`fakeAutomation.failLater(100); return 1;`);
    await sleep(400);
    const logs = await getLogs({ since: reply.logSeq, package: 'fake-automation' });
    assert.equal(logs.entries.length, 1);
    assert.equal(logs.entries[0].fromEval, false);
    assert.deepEqual(logs.entries[0].packages, ['fake-automation']);
    assert.match(logs.entries[0].text, /workflow failed Error: target is not defined/);
    assert.equal((await getLogs({ since: reply.logSeq, package: 'other-module' })).entries.length, 0);
  });

  await check('uncaught exceptions and unhandled rejections are captured', async () => {
    const before = (await getLogs()).lastSeq;
    window.dispatchEvent(Object.assign(new Event('error'), { message: 'Uncaught ReferenceError: nope', error: new ReferenceError('nope') }));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('promise went wrong') }));
    await sleep(200);
    const logs = await getLogs({ since: before });
    assert.deepEqual(logs.entries.map((e) => [e.source, e.text]), [
      ['uncaught', 'Uncaught ReferenceError: nope'],
      ['rejection', 'promise went wrong'],
    ]);
  });

  await check('credentials are redacted before leaving the browser, in logs and in eval output', async () => {
    const before = (await getLogs()).lastSeq;
    const secrets = [
      'login failed password=hunter22 api_key: "abc123" cobalt-token=zzz999 token=plain123 Token Goblin is fine',
      'https://example.test/hook?user=bob&token=qwerty123&x=1',
      'Authorization: Bearer abcdefgh12345678',
      'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'Cookie: session=abc123; refresh=anotherSecret456',
      '{"token":"abcdefghijklmnopqrstuvwxyzABCDEF","name":"kept","apiKey":"k-123"}',
      'sent with Bearer abcdefgh12345678 ok',
      'client_secret=hunter22 openai_api_key=sk-short123 hub_token=abc12345',
      'https://gm:secretpass@foundry.example/api',
      '{"headers":{"Authorization":"Bearer tok12345678"},"status":502,"reason":"Bad Gateway"}',
      'password="two word secret" then more',
      `{"password":"abc'restOfSecret","note":"an \\"escaped\\" value"}`,
      '{"tokenName":"Goblin","tokenId":"abc123"} Secret: a hidden door',
      'time: password=afterAnotherKey',
    ].join('\n');
    const expected = [
      'login failed password=[redacted] api_key: "[redacted]" cobalt-token=[redacted] token=[redacted] Token Goblin is fine',
      'https://example.test/hook?user=bob&token=[redacted]&x=1',
      'Authorization: [redacted]',
      'Authorization: [redacted]',
      'Cookie: [redacted]',
      '{"token":"[redacted]","name":"kept","apiKey":"[redacted]"}',
      'sent with Bearer [redacted] ok',
      'client_secret=[redacted] openai_api_key=[redacted] hub_token=[redacted]',
      'https://gm:[redacted]@foundry.example/api',
      '{"headers":{"Authorization":"[redacted]"},"status":502,"reason":"Bad Gateway"}',
      'password="[redacted]" then more',
      `{"password":"[redacted]","note":"an \\"escaped\\" value"}`,
      '{"tokenName":"Goblin","tokenId":"abc123"} Secret: a hidden door',
      'time: password=[redacted]',
    ].join('\n');
    console.error(secrets);
    console.warn('blob ' + 'A1b2'.repeat(12));
    console.warn('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl');
    console.warn('padded ' + 'Q1w2'.repeat(10) + 'ab== ' + '-'.repeat(60) + ' aVeryLongFunctionNameWithoutAnyDigitsInItAtAllReally');
    await sleep(200);
    assert.deepEqual((await getLogs({ since: before })).entries.map((e) => e.text), [
      expected,
      'blob [redacted]',
      'jwt [redacted]',
      'padded [redacted] ' + '-'.repeat(60) + ' aVeryLongFunctionNameWithoutAnyDigitsInItAtAllReally',
    ]);
    const reply = await evalCode(`console.log(${JSON.stringify(secrets)}); return 1;`);
    assert.deepEqual(reply.logs, [{ level: 'log', text: expected }]);
  });

  await check('everyday credential shapes are redacted: plain "token:", empty user names, "@" in passwords, known key prefixes', async () => {
    const before = (await getLogs()).lastSeq;
    const cases = [
      ['token: abc123 secret: s3cr3tvalue', 'token: [redacted] secret: [redacted]'],
      ['token: "abc123" Secret: longenoughtobeakey', 'token: "[redacted]" Secret: [redacted]'],
      // Everyday tabletop text is left alone.
      ['Token: Goblin Secret: a hidden door token: "Goblin" Token: 5', 'Token: Goblin Secret: a hidden door token: "Goblin" Token: 5'],
      ['redis://:sup3rSecret@cache.local:6379/0', 'redis://:[redacted]@cache.local:6379/0'],
      ['mongodb://admin:p@ssw0rdMore@db.local/x', 'mongodb://admin:[redacted]@db.local/x'],
      ['amqp://user:pa@ss@mq.local?x=1 next', 'amqp://user:[redacted]@mq.local?x=1 next'],
      ['http://localhost:30000/modules/x.js mail gm@example.com', 'http://localhost:30000/modules/x.js mail gm@example.com'],
      ['{"url":"http://host:8080","email":"gm@example.com"}', '{"url":"http://host:8080","email":"gm@example.com"}'],
      ['aws AKIAIOSFODNN7EXAMPLE stripe sk_live_abc123DEF456 github ghp_abcdefghij0123456789ABCD', 'aws [redacted] stripe [redacted] github [redacted]'],
    ];
    console.error(cases.map(([input]) => input).join('\n'));
    const [entry] = (await until(async () => { const logs = await getLogs({ since: before }); return logs.entries.length && logs; }, 'the log entry')).entries;
    assert.deepEqual(entry.text.split('\n'), cases.map(([, output]) => output));
  });

  await check('a credential is redacted even when its line is cut before the value ends, and in logged objects', async () => {
    const before = (await getLogs()).lastSeq;
    // The closing quote of the password lies beyond what a log entry keeps.
    console.error(`${'x'.repeat(1900)} {"password":"${'S'.repeat(3000)}"}`);
    console.warn('settings', { endpoint: 'https://w.example', apiKey: 'K'.repeat(30_000), nested: { password: 'P'.repeat(40) }, apiKeys: ['A1'.repeat(10)] });
    console.warn('multi password="first line\nsecond SECRETLINE" end');
    const entries = await until(async () => { const logs = await getLogs({ since: before }); return logs.entries.length === 3 && logs.entries; }, 'all three entries');
    assert.match(entries[0].text, /"password":"\[redacted\]$/);
    assert.ok(!/SSSS/.test(entries[0].text));
    assert.equal(entries[1].text, 'settings {"endpoint":"https://w.example","apiKey":"[redacted]","nested":{"password":"[redacted]"},"apiKeys":"[redacted]"}');
    assert.equal(entries[2].text, 'multi password="[redacted]" end', 'a quoted value runs across a line break');
    const reply = await evalCode(`console.log(${JSON.stringify(`${'y'.repeat(7900)} password="${'Q'.repeat(3000)}"`)}); return 1;`);
    assert.match(reply.logs[0].text, /password="\[redacted\]$/);
  });

  await check('a warning raised inside one of the hub\'s own tools is not marked as coming from eval', async () => {
    const before = (await getLogs()).lastSeq;
    const lookUp = globalThis.fromUuid;
    globalThis.fromUuid = async (uuid) => {
      console.warn('looked up during a fixed tool');
      return lookUp(uuid);
    };
    try {
      await callTool('foundry_document', { uuid: 'Actor.g1' });
    } finally {
      globalThis.fromUuid = lookUp;
    }
    const [entry] = await until(async () => { const logs = await getLogs({ since: before, contains: 'fixed tool' }); return logs.entries.length && logs.entries; }, 'the warning');
    assert.equal(entry.fromEval, false);
    assert.ok(entry.stack.some((frame) => frame.includes('foundry-mcp-tool.js')), 'the tool is named in the stack');
  });

  await check('level, text and limit filters work; console.log is not retained', async () => {
    const before = (await getLogs()).lastSeq;
    console.log('just chatter');
    fixture.warnNow('first warning');
    console.error('an error');
    fixture.warnNow('second warning');
    await sleep(200);
    assert.deepEqual((await getLogs({ since: before })).entries.map((e) => e.text), ['first warning', 'an error', 'second warning']);
    assert.deepEqual((await getLogs({ since: before, level: 'error' })).entries.map((e) => e.text), ['an error']);
    assert.deepEqual((await getLogs({ since: before, contains: 'WARNING' })).entries.map((e) => e.text), ['first warning', 'second warning']);
    const limited = await getLogs({ since: before, limit: 1 });
    assert.equal(limited.matched, 3);
    assert.deepEqual(limited.entries.map((e) => e.text), ['second warning']);
    const older = await getLogs({ since: before, limit: 1, before: limited.olderBefore });
    assert.deepEqual([older.entries.map((e) => e.text), older.matched], [['an error'], 2]);
  });

  await check('a repeating error collapses into one entry with a count, but not across different sources', async () => {
    const before = (await getLogs()).lastSeq;
    const again = () => console.warn('same thing again');
    for (let i = 0; i < 5; i++) again();
    await evalCode(`console.warn('same thing again');`); // same text, but from evaluated code
    await sleep(200);
    const logs = await getLogs({ since: before });
    assert.deepEqual(logs.entries.map((e) => [e.count, e.fromEval]), [[5, false], [1, true]]);
    // Same text and same kind of source, but logged from two different places.
    const start = (await getLogs()).lastSeq;
    const fromHere = () => console.warn('one message, two origins');
    const fromThere = () => console.warn('one message, two origins');
    fromHere();
    fromThere();
    await sleep(200);
    assert.deepEqual((await getLogs({ since: start })).entries.map((e) => e.count), [1, 1]);
  });

  await check('huge results and chatty code are cut down in the browser', async () => {
    const reply = await evalCode(`
      for (let i = 0; i < 500; i++) console.log('line ' + i);
      return 'done';`);
    assert.equal(reply.result, 'done');
    assert.equal(reply.logs.length, 200);
    assert.equal(reply.logsDropped, 300);
    // The hub caps the reply at 80,000 characters and says how much it cut off,
    // which reveals how much the browser sent. Unbounded, each of these is about a million characters.
    const sentChars = async (code) => {
      const text = (await callTool('foundry_eval', { code })).content[0].text;
      assert.ok(text.length <= 80_000, 'the reply is within the limit');
      const cut = JSON.parse(text); // a cut reply is still JSON, and keeps the fields a caller needs
      assert.equal(typeof cut.logSeq, 'number');
      assert.deepEqual(cut.logs, []);
      assert.match(JSON.stringify(cut.result), /\[Truncated/);
      return cut.truncated.chars;
    };
    assert.ok((await sentChars(`return 'x'.repeat(1_000_000);`)) < 450_000, 'long strings are cut');
    assert.ok((await sentChars(`return Array.from({ length: 100_001 }, (_, i) => 100_000 + i);`)) < 600_000, 'long lists are cut');
    assert.ok((await sentChars(`return new Set(Array.from({ length: 100_001 }, (_, i) => 100_000 + i));`)) < 600_000, 'long sets are cut');
    assert.ok((await sentChars(`return { ['k'.repeat(1_000_000)]: 1 };`)) < 450_000, 'long keys are cut');
    assert.ok((await sentChars(`return { toObject: () => 'x'.repeat(1_000_000) };`)) < 450_000, 'text from toObject() is cut');
    // Text that doubles in size when written as JSON still ends up within the limit.
    assert.ok((await sentChars(`return '"'.repeat(300_000);`)) > 80_000);
  });

  await check('a log reply that is too long drops its oldest entries and stays valid JSON', async () => {
    const before = (await getLogs()).lastSeq;
    for (let i = 0; i < 50; i++) console.warn(`entry ${i} ${'lorem ipsum '.repeat(160)}`);
    await until(async () => (await getLogs({ since: before, limit: 1 })).matched === 50, 'fifty entries to arrive');
    const result = await callTool('foundry_logs', { since: before, limit: 200 });
    assert.ok(result.content[0].text.length <= 80_000);
    const logs = payload(result);
    assert.equal(logs.matched, 50);
    assert.ok(logs.entriesOmitted > 0);
    assert.equal(logs.entries.length + logs.entriesOmitted, 50);
    assert.match(logs.entries.at(-1).text, /^entry 49 /, 'the newest entries are the ones kept');
  });

  await check('a page too long for one reply is shortened by whole rows, and its cursor skips nothing', async () => {
    // 300 documents with long names: far more than fit in one reply.
    const many = new Collection(Array.from({ length: 300 }, (_, i) => [`j${i}`, { id: `j${i}`, uuid: `JournalEntry.j${i}`, name: `entry ${String(i).padStart(3, '0')} ${'lorem '.repeat(80)}`, type: null, folder: null }]));
    game.collections.set('JournalEntry', many);
    try {
      const seen = [];
      let offset = 0;
      for (let pages = 0; offset !== undefined && pages < 20; pages++) {
        const reply = await callTool('foundry_documents', { type: 'JournalEntry', limit: 500, offset });
        assert.ok(reply.content[0].text.length <= 80_000);
        const result = payload(reply).result;
        assert.equal(JSON.stringify(result).includes('[Truncated'), false, 'whole rows, not cut ones');
        seen.push(...result.documents.map((doc) => doc.id));
        offset = result.nextOffset;
      }
      assert.deepEqual(seen, [...many.keys()], 'every document once, in order');
    } finally {
      game.collections.delete('JournalEntry');
    }
    // Logs: the oldest are left out, and olderBefore leads back to them. A fresh one-second window first, so the
    // tab's rate limit (100 entries a second) cannot drop any of the forty.
    await sleep(1100);
    const before = (await getLogs()).lastSeq;
    for (let i = 0; i < 40; i++) console.warn(`page ${String(i).padStart(2, '0')} ${'dolor '.repeat(500)}`);
    await until(async () => (await getLogs({ since: before, limit: 1 })).matched === 40, 'forty entries');
    const texts = [];
    let cursor;
    for (let pages = 0; pages < 10; pages++) {
      const logs = await getLogs({ since: before, limit: 200, ...(cursor ? { before: cursor } : {}) });
      texts.unshift(...logs.entries.map((entry) => entry.text.slice(0, 7)));
      cursor = logs.olderBefore;
      if (!cursor) break;
    }
    assert.deepEqual(texts, Array.from({ length: 40 }, (_, i) => `page ${String(i).padStart(2, '0')}`));
  });

  await check('a flood is rate-limited in the browser and the buffer stays bounded', async () => {
    await sleep(1100); // start a fresh one-second window
    for (let i = 0; i < 300; i++) console.error(`flood ${i}`);
    await sleep(1100);
    console.error('after the flood');
    await sleep(200);
    const logs = await getLogs({ limit: 200 });
    assert.ok(logs.entries.length <= 60, 'hub keeps at most logLimit entries');
    assert.ok(logs.evicted > 0);
    assert.ok(logs.entries.filter((e) => e.text.startsWith('flood')).length <= 100);
    assert.ok(logs.entries.at(-1).droppedBefore >= 200, 'the next entry says how many were dropped');
  });

  // ------------------------------------------------------- access and origins
  await check('a second GM tab is turned away while the first is connected', async () => {
    assert.deepEqual(await rawSocket(PORT, ORIGIN), { outcome: 'closed', code: 4001 });
  });

  await check('a web page cannot call the MCP endpoint, and only POST is served', async () => {
    assert.equal((await mcp('tools/list', {}, { headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await mcp('tools/list', {}, { headers: { origin: 'null' } })).status, 403);
    assert.equal((await mcp('tools/list', {}, { httpMethod: 'GET' })).status, 405);
    // DNS rebinding: the request reaches loopback but names another host. fetch cannot fake Host, so go lower.
    const rebound = await new Promise((resolve) =>
      request({ host: '127.0.0.1', port: PORT, path: '/mcp', method: 'POST', headers: { host: 'attacker.example' } }, (res) => resolve(res.statusCode)).end('{}')
    );
    assert.equal(rebound, 403);
    // Without the token a caller learns nothing about the endpoint, not even which methods it serves.
    assert.equal((await mcp('tools/list', {}, { httpMethod: 'GET', port: TOKEN_PORT })).status, 401);
    const tooBig = await new Promise((resolve) =>
      request({ host: '127.0.0.1', port: PORT, path: '/mcp', method: 'POST', headers: { 'content-length': 5_000_000 } }, (res) => resolve(res.statusCode))
        .on('error', () => resolve('reset'))
        .end('{}')
    );
    assert.equal(tooBig, 413);
  });

  await check('a page from another origin cannot pose as Foundry', async () => {
    assert.equal((await rawSocket(PORT, 'https://evil.example')).outcome, 'rejected');
  });

  await check('a module of another protocol version is turned away at once and does not hold the GM slot', async () => {
    // Also on a hub with a pairing token, where it is turned away once it has proved itself.
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, MODULE_TOKEN, { reported: { protocol: 5 } }), { outcome: 'closed', code: 4006 });
    const old = await rawSocket(BARE_PORT, ORIGIN, undefined, { reported: { protocol: 5 } });
    assert.equal(old.code, 4006);
    assert.equal(payload(await callTool('foundry_logs', { limit: 1 }, { port: BARE_PORT })).connected, false);
    const current = await rawSocket(BARE_PORT, ORIGIN);
    assert.equal(current.outcome, 'welcomed', 'a matching module can still connect');
    current.ws.close();
    await until(async () => !payload(await callTool('foundry_logs', { limit: 1 }, { port: BARE_PORT })).connected, 'the hub to notice the close');
  });

  await check('connections that have not proved themselves are few and small', async () => {
    // A first message far larger than any hello ends the connection before it is parsed.
    const big = await rawSocket(BARE_PORT, ORIGIN, undefined, { firstMessage: JSON.stringify({ hello: { world: 'x'.repeat(10_000) } }) });
    assert.equal(big.outcome, 'closed');
    assert.ok([1006, 1009].includes(big.code), 'closed before it was read: ' + big.code);
    // Four sockets that say nothing fill the handshake slots; a fifth is refused until one goes.
    const idle = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => {
      const ws = new NodeWebSocket(`ws://127.0.0.1:${BARE_PORT}/foundry`, { headers: { origin: ORIGIN } });
      ws.on('open', () => resolve(ws));
    })));
    assert.equal((await rawSocket(BARE_PORT, ORIGIN)).outcome, 'rejected', 'refused before the upgrade');
    idle.forEach((ws) => ws.close());
    await sleep(200);
    const tab = await rawSocket(BARE_PORT, ORIGIN);
    assert.equal(tab.outcome, 'welcomed');
    tab.ws.close();
    await until(async () => !payload(await callTool('foundry_logs', { limit: 1 }, { port: BARE_PORT })).connected, 'the hub to notice the close');
  });

  await check('malformed socket messages close that socket and leave the hub running', async () => {
    // Broken input closes the socket with 4002; input that is merely not a hello is ignored until the handshake deadline.
    for (const [firstMessage, expected] of [
      ['not json', 4002],
      ['{"hello":{"world":{"toString":null}}}', 4002],
      ['{"hello":{"world":"w"}}', 4002],
      ['{"hello":null}', 'ignored'],
      ['[]', 'ignored'],
    ]) {
      const result = await Promise.race([rawSocket(PORT, ORIGIN, undefined, { firstMessage }), sleep(1500).then(() => ({ outcome: 'ignored' }))]);
      assert.equal(result.code ?? result.outcome, expected, firstMessage);
    }
    assert.equal((await evalCode('return 7')).result, 7);
  });

  await check('a log line with an impossible time is kept and does not cost the connection', async () => {
    // This hub was given its origin as "http://LOCALHOST:30000/"; being welcomed shows it was normalised.
    const tab = await rawSocket(BARE_PORT, ORIGIN);
    assert.equal(tab.outcome, 'welcomed');
    const times = [1e20, 8.64e15 + 1, -1e20, 'soon', null, 1e12];
    times.forEach((time, i) => tab.ws.send(JSON.stringify({ log: { time, level: 'warn', text: `odd time ${i}` } })));
    const logs = await until(async () => {
      const found = payload(await callTool('foundry_logs', { contains: 'odd time' }, { port: BARE_PORT }));
      return found.entries.length === times.length && found;
    }, 'all six log lines');
    assert.equal(logs.connected, true);
    assert.ok(logs.entries.every((entry) => !Number.isNaN(Date.parse(entry.time))));
    assert.equal(logs.entries.at(-1).time, '2001-09-09T01:46:40.000Z', 'a sensible time is still used as given');
    tab.ws.close();
    await until(async () => !payload(await callTool('foundry_logs', { limit: 1 }, { port: BARE_PORT })).connected, 'the hub to notice the close');
  });

  await check('a socket that fails to send costs one call, not the hub, and the signed sequence has no gap', async () => {
    // A stand-in tab that never answers, on a hub that signs its commands and whose sockets fail on demand.
    const tab = await rawSocket(FAULT_PORT, ORIGIN, MODULE_TOKEN);
    assert.equal(tab.outcome, 'welcomed');
    const seqs = [];
    tab.ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.method) seqs.push(msg.seq);
    });
    const options = { port: FAULT_PORT };
    const unsent = await callTool('foundry_eval', { code: '/* FAULT_SEND */ return 1' }, options);
    assert.equal(unsent.isError, true);
    assert.match(unsent.content[0].text, /could not be sent to Foundry/);
    // The cancel that follows a timeout is sent from a timer, where a throw would end the process.
    const timedOut = await callTool('foundry_eval', { code: '/* FAULT_CANCEL */ return 1', timeoutMs: 1000 }, options);
    assert.match(timedOut.content[0].text, /Timed out/);
    // Still running, and neither call kept a slot. Of the sixteen slots, one holds the change tracker's installation,
    // which this silent tab never answers: fifteen more are accepted and the other two refused.
    const more = Array.from({ length: 17 }, () => callTool('foundry_eval', { code: 'return 1', timeoutMs: 1000 }, options));
    const replies = await Promise.all(more);
    assert.equal(replies.filter((r) => /already running/.test(r.content[0].text)).length, 2);
    assert.equal(replies.filter((r) => /Timed out/.test(r.content[0].text)).length, 15);
    // Sends that failed used no sequence number, so a real module would still accept every command after them.
    assert.ok(seqs.length >= 17);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
    tab.ws.close();
  });

  await check('a reply the module did not sign is never believed', async () => {
    // The previous check's tab must be gone first, or this one is turned away as a second tab.
    await until(async () => !payload(await callTool('foundry_logs', { limit: 1 }, { port: FAULT_PORT })).connected, 'the previous tab to disconnect');
    const tab = await rawSocket(FAULT_PORT, ORIGIN, MODULE_TOKEN);
    assert.equal(tab.outcome, 'welcomed');
    tab.ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.method === 'eval') tab.ws.send(JSON.stringify({ reply: JSON.stringify({ id: msg.id, ok: true, result: 'forged', logs: [] }), mac: '00'.repeat(32) }));
    });
    const call = await callTool('foundry_eval', { code: 'return 1', timeoutMs: 5000 }, { port: FAULT_PORT });
    assert.equal(call.isError, true);
    assert.doesNotMatch(call.content[0].text, /forged/);
    assert.match(call.content[0].text, /disconnected|not connected/);
  });

  await check('clients that open with an MCP initialize handshake are served', async () => {
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'foundry');
    assert.match(init.result.instructions, /foundry_status first/);
  });

  await check('the official MCP client connects, lists the tools and calls one', async () => {
    const client = new Client({ name: 'foundry-mcp-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ALL_TOOLS);
    const reply = await client.callTool({ name: 'foundry_eval', arguments: { code: 'return 6 * 7' } });
    assert.equal(JSON.parse(reply.content[0].text).result, 42);
    await client.close();
  });

  await check('a client that disconnects stops holding a slot and the code is told to stop', async () => {
    const gone = new AbortController();
    const call = fetch(`http://127.0.0.1:${PORT}/mcp`, {
      method: 'POST',
      signal: gone.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'foundry_eval', arguments: { code: `await new Promise((r) => signal.addEventListener('abort', r)); globalThis.clientGone = true;`, timeoutMs: 60_000 } } }),
    }).catch(() => 'aborted');
    await sleep(400);
    gone.abort();
    assert.equal(await call, 'aborted');
    await sleep(400);
    assert.equal((await evalCode('return globalThis.clientGone === true')).result, true);
  });

  await check('a call in flight when Foundry disconnects fails at once instead of timing out', async () => {
    const call = callTool('foundry_eval', { code: 'await new Promise(() => {});', timeoutMs: 60_000 });
    await sleep(300);
    moduleSockets.at(-1).close();
    assert.match((await call).content[0].text, /disconnected before replying/);
    await sleep(6000); // reconnects
    assert.equal((await evalCode('return 3')).result, 3);
  });

  await check('logs survive a Foundry disconnect, stay readable, and are bounded by markers', async () => {
    await callTool('foundry_logs', { clear: true });
    console.warn('before the reload');
    await sleep(200);
    moduleSockets.at(-1).close(); // the module reconnects 5 s after a close
    await sleep(500);
    let logs = await getLogs();
    assert.equal(logs.connected, false);
    assert.deepEqual(logs.entries.map((e) => e.text.slice(0, 20)), ['before the reload', 'Foundry disconnected']);
    console.error('raised while disconnected');
    await sleep(6000);
    logs = await getLogs();
    assert.equal(logs.connected, true);
    assert.deepEqual(logs.entries.map((e) => [e.source, e.text.slice(0, 25)]), [
      ['console', 'before the reload'],
      ['bridge', 'Foundry disconnected (wor'],
      ['bridge', 'Foundry reconnected (same'],
      ['console', 'raised while disconnected'],
    ]);
    assert.equal((await evalCode('return 2')).result, 2);
  });

  await check('clear empties the buffer for everyone', async () => {
    assert.ok((await getLogs({ clear: true })).entries.length > 0);
    assert.equal((await getLogs()).entries.length, 0);
  });

  await check('a world that is not on the allowlist gets no code and keeps no logs', async () => {
    game.world.id = 'live-campaign';
    moduleSockets.at(-1).close();
    await sleep(6000); // module reconnects and says hello with the new world id
    const result = await callTool('foundry_eval', { code: 'return 1' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not on this hub's allowlist/);
    console.error('private thing from the live campaign');
    await sleep(200);
    assert.equal((await getLogs({ contains: 'private thing' })).entries.length, 0);
    assert.equal((await getLogs()).world, null, 'its id is not reported to clients');
    // It did not take the one connection slot: the test world's tab can still connect.
    const testWorldTab = await rawSocket(PORT, ORIGIN);
    assert.equal(testWorldTab.outcome, 'welcomed');
    testWorldTab.ws.close();
    game.world.id = 'test-world';
  });

  // ------------------------------------------------------------------- token
  await check('a hub with a token refuses MCP calls without it', async () => {
    assert.equal((await mcp('tools/list', {}, { port: TOKEN_PORT })).status, 401);
    assert.equal((await mcp('tools/list', {}, bearer('wrong'))).status, 401);
    assert.equal((await toolNames(bearer(TOKEN))).length, ALL_TOOLS.length);
    assert.equal((await mcp('tools/list', {}, bearer(MODULE_TOKEN))).status, 401, 'the pairing token is not a client token');
  });

  await check('a module without the right token cannot connect to a token hub', async () => {
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, 'wrong'), { outcome: 'closed', code: 4003 });
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, TOKEN), { outcome: 'closed', code: 4003 }, 'the client token does not pair a module');
    const before = moduleSockets.length;
    await startModule(`ws://127.0.0.1:${TOKEN_PORT}/foundry`, ''); // real module, no token configured
    assert.equal(moduleSockets.length, before + 1);
    assert.equal(moduleSockets.at(-1).closeCode, 4003, 'the module itself gave up, with the token-trouble code');
    assert.match((await callTool('foundry_status', {}, bearer(TOKEN))).content[0].text, /not connected/);
    // Without a pairing token, and without being told that is intended, the module does not connect at all. A token
    // left in the 0.6 "Hub token" setting (the client token, then) is not used for pairing.
    const sockets = moduleSockets.length;
    settings['foundry-mcp.token'] = TOKEN;
    try {
      await startModule(`ws://127.0.0.1:${TOKEN_PORT}/foundry`, '', undefined, { allowNoToken: false });
    } finally {
      settings['foundry-mcp.token'] = '';
    }
    assert.equal(moduleSockets.length, sockets);
  });

  await check('a relay cannot change the world the module reported', async () => {
    // The proof is computed over "test-world", but the hello that reaches the hub says otherwise.
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, MODULE_TOKEN, { claimedWorld: 'another-world' }), { outcome: 'closed', code: 4003 });
  });

  await check('a relay cannot move text between the fields the module reported', async () => {
    // Joined with line breaks, these two hellos are the same text, so the module's proof fits both.
    const reported = { world: 'test-world\nx', core: 'x', system: '14', session: 'sess' };
    const relayed = { world: 'test-world', core: 'x', system: 'x', session: '14\nsess' };
    assert.equal(bindingOf({ nonce: 'abc', protocol: 5, ...reported }, 'n'), bindingOf({ nonce: 'abc', protocol: 5, ...relayed }, 'n'));
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, MODULE_TOKEN, { reported, relayed }), { outcome: 'closed', code: 4002 });
    assert.deepEqual(await rawSocket(TOKEN_PORT, ORIGIN, MODULE_TOKEN, { reported }), { outcome: 'closed', code: 4002 });
  });

  await check('a module with the token proves itself, checks the hub, and then works', async () => {
    game.system = { id: 'dnd5e', title: 'Dungeons & Dragons Fifth Edition', version: '6.1.2' };
    // Something prints the token during world start-up, before the module has read its own setting.
    await startModule(`ws://127.0.0.1:${TOKEN_PORT}/foundry`, MODULE_TOKEN, () => console.error(`startup leak ${MODULE_TOKEN} end`));
    const status = payload(await callTool('foundry_status', {}, bearer(TOKEN))).result;
    assert.equal(status.core, manifest.compatibility.verified);
    assert.equal(status.system, 'dnd5e');
    assert.equal(status.systemVersion, '6.1.2');
    assert.deepEqual(status.activeModules, [`foundry-mcp@${manifest.version}`]);
    const startup = payload(await callTool('foundry_logs', { contains: 'startup leak' }, bearer(TOKEN)));
    assert.deepEqual(startup.entries.map((e) => e.text), ['startup leak [redacted] end']);
    assert.equal((await evalCode('return 40 + 2', {}, bearer(TOKEN))).result, 42);
    // Signed commands keep working in sequence, and the hub token is scrubbed from output.
    const reply = await evalCode(`console.log('leaked ${MODULE_TOKEN} here'); return 'second';`, {}, bearer(TOKEN));
    assert.equal(reply.result, 'second');
    assert.deepEqual(reply.logs, [{ level: 'log', text: 'leaked [redacted] here' }]);
    // A signed cancel reaches the code it refers to, even though it is a much shorter message than the eval.
    const padding = '/* ' + 'x'.repeat(200_000) + ' */';
    const slow = await callTool('foundry_eval', { code: `${padding} await new Promise((r) => signal.addEventListener('abort', r)); globalThis.signedCancel = true;`, timeoutMs: 1000 }, bearer(TOKEN));
    assert.match(slow.content[0].text, /Timed out/);
    await sleep(300);
    assert.equal((await evalCode('return globalThis.signedCancel === true', {}, bearer(TOKEN))).result, true);
  });

  // A stand-in hub, for behaviour the real hub never shows. `wrongProof` answers the challenge
  // without knowing the token; otherwise it completes the handshake honestly and then sends an
  // unsigned command, as something sitting between the module and the real hub would.
  const fakeHub = async ({ wrongProof, replay, badId, unsignedWelcome }) => {
    const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => fake.on('listening', resolve));
    const closed = new Promise((resolve) => {
      fake.on('connection', (ws) => {
        let hello;
        ws.on('close', (code) => resolve(code));
        ws.on('message', (data) => {
          const msg = JSON.parse(data);
          if (msg.hello) {
            hello = msg.hello;
            const proof = wrongProof ? '00'.repeat(32) : sign(MODULE_TOKEN, `hub\n${bindingOf(msg.hello, 'hubnonce')}`).toString('hex');
            ws.send(JSON.stringify({ challenge: { nonce: 'hubnonce', proof } }));
          } else if (msg.proof) {
            const key = sign(MODULE_TOKEN, `session\n${bindingOf(hello, 'hubnonce')}`);
            ws.send(JSON.stringify({ welcome: true, ...(unsignedWelcome ? {} : { mac: sign(key, 'welcome').toString('hex') }) }));
            const signed = (id, code) => JSON.stringify({ id, method: 'eval', params: { code, source: 'eval' }, seq: 1, mac: sign(key, JSON.stringify([1, 'eval', id, code, 'eval'])).toString('hex') });
            if (replay) {
              // One genuinely signed command, sent twice.
              const command = signed(randomUUID(), 'globalThis.replayed = (globalThis.replayed ?? 0) + 1;');
              ws.send(command);
              ws.send(command);
            } else if (badId) {
              // Correctly signed, but the id is not a UUID: the shape a field-shifting relay would need.
              ws.send(signed('not-a-uuid\nreturn;', 'globalThis.injected = true;'));
            } else ws.send(JSON.stringify({ id: randomUUID(), method: 'eval', params: { code: 'globalThis.injected = true;', source: 'eval' }, seq: 1, mac: '00' }));
          }
        });
      });
    });
    await startModule(`ws://127.0.0.1:${fake.address().port}/foundry`, MODULE_TOKEN);
    const code = await closed;
    await new Promise((resolve) => fake.close(resolve));
    return code;
  };

  await check('a module refuses a hub whose proof is wrong, and sends it nothing more', async () => {
    assert.equal(await fakeHub({ wrongProof: true }), 4003);
    assert.equal(globalThis.injected, undefined);
  });

  await check('a module refuses a command the hub did not sign', async () => {
    assert.equal(await fakeHub({ wrongProof: false }), 4003);
    assert.equal(globalThis.injected, undefined);
  });
  await check('a module refuses a welcome the hub did not sign, before sending it anything', async () => {
    globalThis.injected = undefined;
    assert.equal(await fakeHub({ unsignedWelcome: true }), 4003);
    assert.equal(globalThis.injected, undefined);
  });

  await check('a module refuses a command whose id is not a plain UUID, signed or not', async () => {
    assert.equal(await fakeHub({ badId: true }), 4003);
    assert.equal(globalThis.injected, undefined);
  });

  await check('a module runs a signed command once and refuses its replay', async () => {
    assert.equal(await fakeHub({ replay: true }), 4003);
    assert.equal(globalThis.replayed, 1);
  });

  await check('a module with a token refuses a hub that cannot prove it knows the token', async () => {
    // BARE_PORT has no token, as a program squatting on the hub port would not.
    await startModule(`ws://127.0.0.1:${BARE_PORT}/foundry`, MODULE_TOKEN);
    assert.equal(moduleSockets.at(-1).closeCode, 4003);
    assert.match((await callTool('foundry_status', {}, { port: BARE_PORT })).content[0].text, /not connected/);
  });

  // ----------------------------------------------------------------- options
  await check('allowEval: false removes foundry_eval and keeps the read-only tools working', async () => {
    assert.deepEqual(await toolNames({ port: READ_PORT }), ['foundry_status', 'foundry_documents', 'foundry_document', 'foundry_settings', 'foundry_scene', 'foundry_screenshot', 'foundry_changes', 'foundry_logs']);
    await startModule(`ws://127.0.0.1:${READ_PORT}/foundry`, '');
    assert.equal(payload(await callTool('foundry_documents', { type: 'Actor' }, { port: READ_PORT })).result.total, 2);
    const refused = await mcp('tools/call', { name: 'foundry_eval', arguments: { code: 'globalThis.ranWithoutEval = true' } }, { port: READ_PORT });
    assert.ok(refused.error || refused.result?.isError, 'foundry_eval is not callable');
    assert.equal(globalThis.ranWithoutEval, undefined);
  });

  await check('allowRead: false removes the document and settings tools', async () => {
    assert.deepEqual(await toolNames({ port: BARE_PORT }), ['foundry_status', 'foundry_logs']);
    const refused = await mcp('tools/call', { name: 'foundry_settings', arguments: {} }, { port: BARE_PORT });
    assert.ok(refused.error || refused.result?.isError, 'foundry_settings is not callable');
  });

  await check('the manifest, the hub package and the MCP server agree on the version, and the manifest installs that release', async () => {
    const hub = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    assert.equal(hub.version, manifest.version);
    const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url), 'utf8'));
    assert.equal(lock.version, manifest.version);
    assert.equal(lock.packages[''].version, manifest.version);
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.version, manifest.version);
    assert.equal(manifest.manifest, `${manifest.url}/releases/latest/download/module.json`);
    assert.equal(manifest.download, `${manifest.url}/releases/download/v${manifest.version}/module.zip`);
  });

  await check('a hub whose config has no tokens creates both, protects the file, and runs code nowhere by default', async () => {
    const saved = JSON.parse(readFileSync(freshConfig, 'utf8'));
    const generated = saved.token;
    assert.ok(generated.length >= 32);
    assert.ok(saved.moduleToken.length >= 32);
    assert.notEqual(saved.moduleToken, generated);
    assert.deepEqual(readdirSync(tmp).filter((name) => name.endsWith('.lock')), [], 'no lock file is left behind');
    // The config was world-readable before the token was added (0644), as a copied example would be.
    if (process.platform !== 'win32') assert.equal(statSync(freshConfig).mode & 0o077, 0, 'config is private after the token is written');
    assert.deepEqual(readdirSync(tmp).filter((name) => name.endsWith('.tmp')), [], 'no temporary token file is left behind');
    const auth = { port: FRESH_PORT, headers: { authorization: `Bearer ${generated}` } };
    assert.equal((await mcp('tools/list', {}, { port: FRESH_PORT })).status, 401);
    assert.equal((await toolNames(auth)).length, ALL_TOOLS.length);
    // An authenticated module in a world, with nothing on the allowlist: connected, but no code runs.
    await startModule(`ws://127.0.0.1:${FRESH_PORT}/foundry`, saved.moduleToken);
    assert.equal((await getLogsFrom(auth)).connected, false, 'a world that is not allowed never becomes the connected world');
    const refused = await callTool('foundry_eval', { code: 'globalThis.ranAnyway = true; return 1' }, auth);
    assert.match(refused.content[0].text, /not on this hub's allowlist/);
    assert.equal(globalThis.ranAnyway, undefined);
    const result = await callTool('foundry_status', {}, auth);
    assert.equal(result.isError, true);
  });

  await check('a configuration with a wrong type stops the hub instead of weakening it', async () => {
    const start = (name, content, env = {}) => {
      const file = join(tmp, name);
      if (content !== undefined) writeFileSync(file, content);
      const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FOUNDRY_MCP_')));
      const run = spawnSync(process.execPath, ['index.js'], {
        cwd: import.meta.dirname,
        env: { ...base, FOUNDRY_MCP_CONFIG: file, FOUNDRY_MCP_PORT: '0', ...env },
        encoding: 'utf8',
        timeout: 5000,
      });
      return { status: run.status, stderr: run.stderr };
    };
    for (const [name, content, expected] of [
      ['eval-string.json', '{ "token": "", "allowEval": "false" }', /"allowEval" must be true or false/],
      ['token-number.json', '{ "token": 5 }', /"token" must be text/],
      ['eval-null.json', '{ "token": "", "allowEval": null }', /"allowEval" must be true or false/],
      ['read-string.json', '{ "token": "", "allowRead": "false" }', /"allowRead" must be true or false/],
      ['worlds-null.json', '{ "token": "", "worlds": null }', /"worlds" must be a list/],
      ['token-short.json', '{ "token": "abc" }', /too short/],
      ['limit.json', '{ "token": "", "logLimit": "not-a-number" }', /"logLimit" must be/],
      ['worlds.json', '{ "token": "", "worlds": "my-world" }', /"worlds" must be a list/],
      ['broken.json', '{ not json', /Cannot read/],
      // Values that used to start a hub which then silently refused everything, or silently ran unprotected.
      ['origin-star.json', '{ "token": "", "origins": ["*"] }', /"origins" does not support "\*"/],
      ['origin-path.json', '{ "token": "", "origins": ["http://localhost:30000/game"] }', /only the scheme, host and port/],
      ['token-blank.json', '{ "token": "   " }', /"token" is blank/],
      ['token-newline.json', '{ "token": "abcdefgh12345678\\nijklmnop" }', /line break or control character/],
      ['limit-huge.json', '{ "token": "", "logLimit": 5000000 }', /"logLimit" must be a whole number from 1 to 10000/],
      // "null" is the origin of every sandboxed page and local file, so it would admit them all.
      ['origin-null.json', '{ "token": "", "origins": ["null"] }', /"null", which is not a page origin/],
      ['origin-file.json', '{ "token": "", "origins": ["file:///C:/game"] }', /which is not a page origin/],
      ['origin-bare.json', '{ "token": "", "origins": ["localhost:30000"] }', /which is not a page origin/],
      ['module-same.json', '{ "token": "abcdefgh12345678", "moduleToken": "abcdefgh12345678" }', /"moduleToken" must differ from "token"/],
      ['module-short.json', '{ "token": "", "moduleToken": "abc" }', /"moduleToken" is too short/],
    ]) {
      const run = start(name, content);
      assert.equal(run.status, 1, name);
      assert.match(run.stderr, expected, name);
    }
    assert.match(start('env.json', '{ "token": "" }', { FOUNDRY_MCP_ALLOW_EVAL: 'maybe' }).stderr, /"allowEval" must be true or false/);
    assert.match(start('env.json', '{ "token": "" }', { FOUNDRY_MCP_ALLOW_READ: '0' }).stderr, /"allowRead" must be true or false/);
    assert.match(start('env.json', undefined, { FOUNDRY_MCP_PORT: 'abc' }).stderr, /"port" must be/);
  });

  await check('a config file that cannot be saved or made private stops the hub', async () => {
    // What happens when the file or its folder belongs to another account, simulated by a preload.
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FOUNDRY_MCP_')));
    const start = (name, content, fault, port = '0', extra = {}) => {
      const file = join(tmp, name);
      writeFileSync(file, content);
      return spawnSync(process.execPath, ['--import', new URL('./test-fixtures/fault-fs.mjs', import.meta.url).href, 'index.js'], {
        cwd: import.meta.dirname,
        env: { ...base, FOUNDRY_MCP_CONFIG: file, FOUNDRY_MCP_PORT: port, FAULT_FS: fault, ...extra },
        encoding: 'utf8',
        timeout: 5000,
      });
    };
    const unsaved = start('unsaved.json', '{ "worlds": [] }', 'write', '0');
    assert.equal(unsaved.status, 1);
    assert.match(unsaved.stderr, /Cannot save a new token/);
    assert.equal(readFileSync(join(tmp, 'unsaved.json'), 'utf8'), '{ "worlds": [] }', 'the old settings survive');
    assert.deepEqual(readdirSync(tmp).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock')), []);
    // Windows has no file modes, so the hub does not try to change them there.
    if (process.platform !== 'win32') {
      // A pairing token in the file needs protecting even when the client token comes from the environment.
      const mixed = start('mixed.json', '{ "moduleToken": "abcdefgh12345678ijkl" }', 'chmod', '0', { FOUNDRY_MCP_TOKEN: 'zyxwvuts98765432abcd' });
      assert.equal(mixed.status, 1);
      assert.match(mixed.stderr, /could not be made private/);
      const exposed = start('exposed.json', '{ "token": "abcdefgh12345678ijkl" }', 'chmod');
      assert.equal(exposed.status, 1);
      assert.match(exposed.stderr, /holds the hub token but could not be made private/);
    }
  });

  await check('starting a second hub on a port in use explains the problem', async () => {
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FOUNDRY_MCP_')));
    const run = spawnSync(process.execPath, ['index.js'], {
      cwd: import.meta.dirname,
      env: { ...base, FOUNDRY_MCP_CONFIG: join(tmp, 'none.json'), FOUNDRY_MCP_PORT: String(PORT), FOUNDRY_MCP_TOKEN: '' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, new RegExp(`Port ${PORT} is already in use`));
    assert.doesNotMatch(run.stderr, /Unhandled 'error' event/);
    assert.equal(existsSync(join(tmp, 'none.json')), false, 'a hub that did not get its port saves nothing');
  });

  await check('two hubs started at once on one new config agree on the secrets they save', async () => {
    const shared = join(tmp, 'shared.json');
    writeFileSync(shared, '{ "worlds": [] }');
    const ports = await Promise.all([startHub({ FOUNDRY_MCP_CONFIG: shared }), startHub({ FOUNDRY_MCP_CONFIG: shared })]);
    const saved = JSON.parse(readFileSync(shared, 'utf8'));
    for (const port of ports) {
      assert.equal((await rawSocket(port, ORIGIN, saved.moduleToken, { hubToken: saved.moduleToken })).outcome, 'welcomed', `hub on ${port} uses the saved pairing token`);
      assert.equal((await mcp('tools/list', {}, { port, headers: { authorization: `Bearer ${saved.token}` } })).result.tools.length, ALL_TOOLS.length, `hub on ${port} uses the saved token`);
    }
  });

  await check('a player\'s browser never connects', async () => {
    const before = moduleSockets.length;
    game.user.isGM = false;
    await startModule(`ws://127.0.0.1:${BARE_PORT}/foundry`, '');
    game.user.isGM = true;
    assert.equal(moduleSockets.length, before);
  });

  await check('code that outlives its timeout still counts against the limit, in the browser', async () => {
    // Sixteen calls that never finish and ignore the abort signal. This runs last: those slots stay taken.
    const stuck = await Promise.all(
      Array.from({ length: 16 }, () => callTool('foundry_eval', { code: 'await new Promise(() => {});', timeoutMs: 1000 }, bearer(TOKEN)))
    );
    assert.ok(stuck.every((r) => /Timed out/.test(r.content[0].text)));
    const next = await callTool('foundry_eval', { code: 'return 1' }, bearer(TOKEN));
    assert.equal(next.isError, true);
    assert.match(next.content[0].text, /still running in Foundry/);
  });

  console.log(`\nALL ${passed} CHECKS PASSED (simulated Foundry)`);
} catch (error) {
  console.error(`\nFAILED after ${passed} passing checks:\n`, error);
  process.exitCode = 1;
} finally {
  for (const hub of hubs) hub.kill();
  await sleep(200);
  rmSync(tmp, { recursive: true, force: true });
  process.exit();
}
