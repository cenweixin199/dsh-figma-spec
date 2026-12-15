/**
 * Client behaviour test: the sidebar setting must register/dispose both the
 * sidebar row and the root main panel its id selects, without a reload.
 *
 * Run: node test/client.mjs
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NS = 'dsh-figma-spec';
let failures = 0;
const check = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}${detail ? ` (${detail})` : ''}`);
  else {
    failures += 1;
    console.error(`  FAIL ${label}${detail ? ` (${detail})` : ''}`);
  }
};

// ------------------------------------------------------------ tiny React hooks
function createReact() {
  let component = null;
  let hooks = [];
  let cursor = 0;
  let tree = null;

  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));
  const createElement = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  });
  const useState = (initial) => {
    const i = cursor++;
    if (!(i in hooks)) hooks[i] = { value: typeof initial === 'function' ? initial() : initial };
    const entry = hooks[i];
    const set = (next) => {
      const value = typeof next === 'function' ? next(entry.value) : next;
      if (Object.is(value, entry.value)) return;
      entry.value = value;
      rerender();
    };
    return [entry.value, set];
  };
  const useMemo = (factory, deps) => {
    const i = cursor++;
    if (!hooks[i] || changed(hooks[i].deps, deps)) hooks[i] = { value: factory(), deps };
    return hooks[i].value;
  };
  const useCallback = (fn, deps) => useMemo(() => fn, deps);
  const useEffect = (effect, deps) => {
    const i = cursor++;
    if (!hooks[i]) hooks[i] = { deps, pending: effect, cleanup: null };
    else if (changed(hooks[i].deps, deps)) {
      hooks[i].pending = effect;
      hooks[i].deps = deps;
    }
  };
  const runEffects = () => {
    for (const entry of hooks) {
      if (!entry || typeof entry.pending !== 'function') continue;
      const effect = entry.pending;
      entry.pending = null;
      if (typeof entry.cleanup === 'function') entry.cleanup();
      const cleanup = effect();
      entry.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  };
  const rerender = () => {
    cursor = 0;
    tree = component({});
    runEffects();
    return tree;
  };
  const mount = (next) => {
    component = next;
    hooks = [];
    return rerender();
  };
  const unmount = () => {
    for (const entry of hooks) {
      if (entry && typeof entry.cleanup === 'function') entry.cleanup();
      if (entry) entry.cleanup = null;
    }
  };
  return {
    api: { createElement, useState, useMemo, useCallback, useEffect },
    mount,
    unmount,
    current: () => tree,
  };
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (typeof node.type === 'function') {
    return find(node.type(node.props), predicate) ?? findChildren(node.children, predicate);
  }
  return findChildren(node.children, predicate);
}

function findChildren(children, predicate) {
  for (const child of children ?? []) {
    const hit = find(child, predicate);
    if (hit) return hit;
  }
  return null;
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// --------------------------------------------------------------- mock runtime
const react = createReact();
let factory = null;
const sandbox = {
  window: { __ModuleLoader__: { load: (definition) => { factory = definition.factory; } } },
  navigator: { language: 'zh-CN' },
  console,
  fetch: (...args) => fetchMock(...args),
};
const TOKEN_PATH = '/plugins/dsh-figma-spec/token';
const SETTINGS_PATH = '/plugins/dsh-figma-spec/settings';
let server = { sidebarPanel: true };
let failNextPost = false;
const posts = [];

async function fetchMock(url, init = {}) {
  const method = init.method ?? 'GET';
  if (url === SETTINGS_PATH && method === 'POST') {
    posts.push(JSON.parse(init.body));
    if (failNextPost) {
      failNextPost = false;
      return { ok: false, status: 500, json: async () => ({ error: 'disk full' }) };
    }
    const patch = posts[posts.length - 1];
    if (typeof patch.sidebarPanel === 'boolean') server = { sidebarPanel: patch.sidebarPanel };
  }
  let body = { error: 'not found' };
  let status = 404;
  if (url === SETTINGS_PATH) {
    status = 200;
    body = { ...server };
  } else if (url === TOKEN_PATH) {
    status = 200;
    body = { configured: false };
  }
  return { ok: status === 200, status, json: async () => JSON.parse(JSON.stringify(body)) };
}

vm.runInNewContext(readFileSync(join(ROOT, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' });
const plugin = factory((name) => {
  if (name === 'react') return react.api;
  throw new Error(`unexpected require: ${name}`);
});

const registered = new Map();
const effects = [];
const bucket = (name) => {
  if (!registered.has(name)) registered.set(name, new Map());
  return registered.get(name);
};
const ctx = {
  effect(fn) {
    const cleanup = fn();
    if (typeof cleanup === 'function') effects.push(cleanup);
    return cleanup;
  },
  locale: { register: () => () => {} },
  slots: {
    inject(name, callback) {
      return callback();
    },
    register(options, component) {
      const table = bucket(options.name);
      const id = options.key ?? options.id;
      if (table.has(id)) throw new Error(`duplicate ${options.name}:${id}`);
      table.set(id, { options, component });
      return () => {
        if (table.get(id)?.options === options) table.delete(id);
      };
    },
  },
};

console.log('\n[1] Enabled at startup registers both surfaces');
plugin.apply(ctx);
await flush();
const main = bucket('main');
const sidebar = bucket('sidebar.panellist');
check('main panel registered', main.get(NS)?.options.key === NS);
check('sidebar row registered', sidebar.get(NS)?.options.id === NS);
check('sidebar row is ordered', sidebar.get(NS)?.options.order === 42);
check('main panel renders the page', typeof main.get(NS)?.component === 'function');

console.log('\n[2] Page switch toggles live without a reload');
const page = bucket('plugins.bundle.config').get(NS)?.component;
react.mount(page);
await flush();
const settingsTab = find(react.current(), (node) => node.props?.role === 'tab' && node.children?.[0] === '设置');
check('settings tab is present', !!settingsTab);
settingsTab?.props?.onClick?.();
await flush();
const switchNode = () => find(react.current(), (node) => node.props?.role === 'switch');
check('switch is rendered', !!switchNode());
check('switch shows the saved on state', switchNode()?.props?.['aria-checked'] === 'true');
switchNode().props.onClick();
await flush();
check('off persists sidebarPanel=false', posts.at(-1)?.sidebarPanel === false);
check('off removes the sidebar row', !sidebar.has(NS));
check('off removes the main panel', !main.has(NS));
check('switch shows off after the response', switchNode()?.props?.['aria-checked'] === 'false');
switchNode().props.onClick();
await flush();
check('on persists sidebarPanel=true', posts.at(-1)?.sidebarPanel === true);
check('on registers the sidebar row', sidebar.has(NS));
check('on registers the main panel', main.has(NS));
check('switch shows on after the response', switchNode()?.props?.['aria-checked'] === 'true');

console.log('\n[3] Failed writes keep the current registrations');
failNextPost = true;
switchNode().props.onClick();
await flush();
check('server still says on', server.sidebarPanel === true);
check('sidebar row still registered', sidebar.has(NS));
check('main panel still registered', main.has(NS));
check('switch reverted to on', switchNode()?.props?.['aria-checked'] === 'true');
check('error is shown', !!find(react.current(), (node) => /disk full/.test(String(node.children?.[0] ?? ''))));

console.log('\n[4] Plugin unload disposes the optional panel');
react.unmount();
await flush();
for (const cleanup of [...effects].reverse()) cleanup();
await flush();
check('main panel disposed', !main.has(NS));
check('sidebar row disposed', !sidebar.has(NS));

console.log(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
