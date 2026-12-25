import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMetaCompliance,
  buildRoutingModel,
  normalizeNode,
  stripMongoFields,
  validateFlowStrict,
} from '../utils/whatsappFlowNormalize.js';

// Mirrors crm_server StrictFlowJsonSchema rules without the zod dependency.

test('rejects navigate actions without next.type=screen', () => {
  const definition = {
    version: '7.3',
    screens: [{
      id: 'A', title: 'A',
      layout: { type: 'SingleColumnLayout', children: [{ type: 'Footer', label: 'Go', 'on-click-action': { name: 'navigate', next: { name: 'B' } } }] },
    }],
  };
  const issues = validateFlowStrict(definition);
  assert.ok(issues.some((issue) => issue.message.includes('navigate.next.type')));
});

test('requires data-source and rejects options on selection components', () => {
  const definition = {
    version: '7.3',
    screens: [{
      id: 'A', title: 'A',
      layout: { type: 'SingleColumnLayout', children: [{ type: 'Dropdown', name: 'pick', label: 'Pick', options: [{ id: 'a', title: 'A' }] }] },
    }],
  };
  const issues = validateFlowStrict(definition);
  assert.ok(issues.some((issue) => issue.message.includes('data-source is required')));
  assert.ok(issues.some((issue) => issue.message.includes("'options' is not allowed")));
});

test('rejects textStyle outside text components and bad Footer/If/Switch/Image nodes', () => {
  const definition = {
    version: '7.3',
    screens: [{
      id: 'A', title: 'A',
      layout: {
        type: 'SingleColumnLayout',
        children: [
          { type: 'TextInput', name: 'field', label: 'Field', textStyle: 'heading' },
          { type: 'Footer', label: 'Only label' },
          { type: 'If', then: [] },
          { type: 'Image' },
        ],
      },
    }],
  };
  const issues = validateFlowStrict(definition);
  assert.ok(issues.some((issue) => issue.message.includes("textStyle' is not allowed")));
  assert.ok(issues.some((issue) => issue.message.includes('Footer requires')));
  assert.ok(issues.some((issue) => issue.message.includes('condition is required')));
  assert.ok(issues.some((issue) => issue.message.includes('src is required')));
});

test('normalizes options into data-source and strips child ids', () => {
  const node = { type: 'Dropdown', id: 'child_1', label: 'Pick', name: 'pick', options: [{ id: 'a', title: 'A' }] };
  normalizeNode(node, false);
  assert.deepEqual(node['data-source'], [{ id: 'a', title: 'A' }]);
  assert.ok(!('options' in node));
  assert.ok(!('id' in node));
});

test('compliance pass appends footers, keeps only the last screen terminal, and rebuilds routing', () => {
  const screens = [
    { id: 'SCREEN_1', title: 'One', layout: { type: 'SingleColumnLayout', children: [{ type: 'TextBody', text: 'Hi' }] } },
    { id: 'SCREEN_2', title: 'Two', layout: { type: 'SingleColumnLayout', children: [{ type: 'TextBody', text: 'Bye' }] } },
  ];
  const { screens: out, routing_model } = applyMetaCompliance(structuredClone(screens), {});
  assert.ok(out[0].layout.children.some((child) => child.type === 'Footer'));
  assert.equal(out[0].terminal, false);
  assert.equal(out[1].terminal, true);
  assert.deepEqual(routing_model, buildRoutingModel(out));
  assert.ok((routing_model.SCREEN_ONE || []).includes('SCREEN_TWO'));
});

test('compliance pass forwards form fields as data fields across screens', () => {
  const screens = [
    { id: 'ONE', title: 'One', layout: { type: 'SingleColumnLayout', children: [{ type: 'TextInput', name: 'city', label: 'City' }] } },
    { id: 'TWO', title: 'Two', layout: { type: 'SingleColumnLayout', children: [{ type: 'TextBody', text: 'Done' }] } },
  ];
  const { screens: out } = applyMetaCompliance(structuredClone(screens), {});
  const nav = out[0].layout.children.find((child) => child.type === 'Footer')['on-click-action'];
  assert.equal(nav.name, 'navigate');
  assert.equal(nav.payload.city, '${form.city}');
  const done = out[1].layout.children.find((child) => child.type === 'Footer')['on-click-action'];
  assert.equal(done.name, 'complete');
  assert.equal(done.payload.city, '${data.city}');
});

test('stripMongoFields keeps screen ids but drops mongo internals', () => {
  const cleaned = stripMongoFields({ _id: 'abc', __v: 0, id: 'SCREEN', nested: { _id: 1, value: 2 } });
  assert.deepEqual(cleaned, { id: 'SCREEN', nested: { value: 2 } });
});
