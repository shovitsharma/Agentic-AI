import { ErrorHandler } from '../errors/ErrorHandler.js';

// Port of crm_server normalize/validation pipeline (Meta Flow JSON v7.3).
// Plain JS (no zod dep): same rules as whatsappFlow.zod.js Strict/Draft schemas.

export const normalizeAction = (action) => {
  if (!action || action.name !== 'navigate') return;
  if (!action.next) {
    if (action.payload && action.payload.screen) {
      action.next = { type: 'screen', name: action.payload.screen };
    }
  } else if (!action.next.type) {
    action.next.type = 'screen';
  }
};

const DATA_SOURCE_TYPES = ['Dropdown', 'CheckboxGroup', 'RadioButtonsGroup', 'ChipsSelector'];

export const transformOptionsToDataSource = (node) => {
  if (DATA_SOURCE_TYPES.includes(node.type) && node.options) {
    node['data-source'] = node.options;
    delete node.options;
  }
};

export const normalizeNode = (node, isScreenRoot = false) => {
  if (!node || typeof node !== 'object') return;
  transformOptionsToDataSource(node);
  if (node['on-click-action']) normalizeAction(node['on-click-action']);
  if (node['on-select-action']) normalizeAction(node['on-select-action']);
  if (node['left-button']?.['on-click-action']) normalizeAction(node['left-button']['on-click-action']);
  if (node['right-button']?.['on-click-action']) normalizeAction(node['right-button']['on-click-action']);
  for (const prop of ['visible', 'enabled', 'required', 'readonly']) {
    if (node[prop] === '') delete node[prop];
  }
  if (Object.prototype.hasOwnProperty.call(node, 'label')) {
    if (node.label === '' || node.label == null) {
      node.label = node.name || (node.type ? String(node.type).replace(/([A-Z])/g, ' $1').trim() : 'Field');
    }
    if (typeof node.label === 'string' && node.label.startsWith('${') && node.label.endsWith('}')) {
      const staticName = node.label.replace(/^\${(data\.|form\.)?/, '').replace(/}$/, '');
      node.label = (staticName.charAt(0).toUpperCase() + staticName.slice(1)).replace(/_/g, ' ');
    }
  }
  if (!isScreenRoot) {
    if (node.id) delete node.id;
    if (node.placeholder) {
      if (!node['helper-text']) node['helper-text'] = node.placeholder;
      delete node.placeholder;
    }
  }
  if (Array.isArray(node.children)) node.children.forEach((c) => normalizeNode(c, false));
  if (node.layout && Array.isArray(node.layout.children)) node.layout.children.forEach((c) => normalizeNode(c, false));
  if (node.cases && Array.isArray(node.cases)) node.cases.forEach((c) => c.then && Array.isArray(c.then) && c.then.forEach((t) => normalizeNode(t, false)));
  if (Array.isArray(node.then)) node.then.forEach((c) => normalizeNode(c, false));
  if (Array.isArray(node.else)) node.else.forEach((c) => normalizeNode(c, false));
  if (Array.isArray(node.default)) node.default.forEach((c) => normalizeNode(c, false));
};

export const buildRoutingModel = (screens) => {
  const model = {};
  const allIds = new Set(screens.map((s) => s.id));
  allIds.forEach((id) => { model[id] = []; });
  const collectNavigates = (node, fromScreenId) => {
    if (!node || typeof node !== 'object') return;
    const checkAction = (action) => {
      if (action?.name === 'navigate' && action.next?.name) {
        const target = action.next.name;
        if (allIds.has(target) && !model[fromScreenId].includes(target)) model[fromScreenId].push(target);
      }
    };
    checkAction(node['on-click-action']);
    checkAction(node['on-select-action']);
    if (node['left-button']) checkAction(node['left-button']['on-click-action']);
    if (node['right-button']) checkAction(node['right-button']['on-click-action']);
    if (Array.isArray(node.children)) node.children.forEach((c) => collectNavigates(c, fromScreenId));
    if (node.layout?.children) node.layout.children.forEach((c) => collectNavigates(c, fromScreenId));
    if (node.cases) node.cases.forEach((c) => c.then?.forEach((t) => collectNavigates(t, fromScreenId)));
    if (Array.isArray(node.then)) node.then.forEach((c) => collectNavigates(c, fromScreenId));
    if (Array.isArray(node.else)) node.else.forEach((c) => collectNavigates(c, fromScreenId));
    if (Array.isArray(node.default)) node.default.forEach((c) => collectNavigates(c, fromScreenId));
  };
  screens.forEach((screen) => collectNavigates(screen, screen.id));
  return model;
};

export const injectScreenDataModels = (screens) => {
  const screenMap = {};
  screens.forEach((s) => { screenMap[s.id] = s; });
  const pendingData = {};
  const scanAction = (action) => {
    if (!action || action.name !== 'navigate') return;
    const dest = action.next?.name;
    if (!dest || !screenMap[dest]) return;
    const payload = action.payload || {};
    if (!pendingData[dest]) pendingData[dest] = {};
    Object.keys(payload).forEach((key) => {
      if (pendingData[dest][key] === undefined) {
        const val = payload[key];
        pendingData[dest][key] = typeof val === 'string' && val.toLowerCase().includes('bool') ? false : '';
      }
    });
  };
  const walkNode = (node) => {
    if (!node || typeof node !== 'object') return;
    scanAction(node['on-click-action']);
    scanAction(node['on-select-action']);
    if (node['left-button']) scanAction(node['left-button']['on-click-action']);
    if (node['right-button']) scanAction(node['right-button']['on-click-action']);
    if (Array.isArray(node.children)) node.children.forEach(walkNode);
    if (node.layout?.children) node.layout.children.forEach(walkNode);
    if (node.cases) node.cases.forEach((c) => c.then?.forEach(walkNode));
    if (Array.isArray(node.then)) node.then.forEach(walkNode);
    if (Array.isArray(node.else)) node.else.forEach(walkNode);
    if (Array.isArray(node.default)) node.default.forEach(walkNode);
  };
  screens.forEach((screen) => walkNode(screen));
  Object.entries(pendingData).forEach(([screenId, keys]) => {
    const screen = screenMap[screenId];
    if (!screen) return;
    if (!screen.data) screen.data = {};
    Object.entries(keys).forEach(([key, exampleVal]) => {
      if (screen.data[key]) return;
      const isBoolean = typeof exampleVal === 'boolean';
      screen.data[key] = { type: isBoolean ? 'boolean' : 'string', __example__: isBoolean ? false : 'value' };
    });
  });
};

export const stripMongoFields = (obj) => {
  if (Array.isArray(obj)) return obj.map(stripMongoFields);
  if (obj !== null && typeof obj === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key === '_id' || key === '__v') continue;
      if (key === 'id' && value && value._bsontype === 'ObjectID') continue;
      out[key] = stripMongoFields(value);
    }
    return out;
  }
  return obj;
};

const isString = (v) => typeof v === 'string';
const isArr = (v) => Array.isArray(v);
const isBool = (v) => typeof v === 'boolean';

const validateAction = (action, issues, path) => {
  if (!action || typeof action !== 'object') {
    issues.push({ message: 'Action must be an object', path });
    return;
  }
  const validNames = ['navigate', 'data_exchange', 'complete', 'open_url', 'update_data'];
  if (!validNames.includes(action.name)) {
    issues.push({ message: `Invalid action name: ${action.name}. Must be one of: ${validNames.join(', ')}`, path: [...path, 'name'] });
  }
  if (action.name === 'navigate') {
    if (!action.next || typeof action.next !== 'object') {
      issues.push({ message: 'navigate action requires next object', path: [...path, 'next'] });
    } else {
      if (!isString(action.next.name)) issues.push({ message: 'navigate.next requires name (screen id)', path: [...path, 'next', 'name'] });
      if (action.next.type !== 'screen') issues.push({ message: 'navigate.next.type must be "screen"', path: [...path, 'next', 'type'] });
    }
  }
  if (action.name === 'open_url' && (!action.payload || !isString(action.payload.url))) {
    issues.push({ message: 'open_url action requires payload.url', path: [...path, 'payload', 'url'] });
  }
};

const TEXT_STYLED = ['TextHeading', 'TextSubheading', 'TextBody', 'TextCaption'];

const validateComponent = (node, issues, path) => {
  if (!node || typeof node !== 'object' || !isString(node.type)) {
    issues.push({ message: 'Component must be an object with valid type', path });
    return;
  }
  if (node.visible !== undefined && !isString(node.visible) && !isBool(node.visible)) {
    issues.push({ message: 'visible must be boolean or string', path: [...path, 'visible'] });
  }
  if (node.textStyle !== undefined && !TEXT_STYLED.includes(node.type)) {
    issues.push({ message: `Property 'textStyle' is not allowed in '${node.type}' component`, path: [...path, 'textStyle'] });
  }
  switch (node.type) {
    case 'TextHeading':
    case 'TextSubheading':
    case 'TextBody':
    case 'TextCaption':
    case 'Text':
      if (!isString(node.text) && !isArr(node.text)) issues.push({ message: 'text is required (string or array)', path: [...path, 'text'] });
      break;
    case 'TextInput':
    case 'TextArea':
      if (!isString(node.name)) issues.push({ message: 'name is required', path: [...path, 'name'] });
      if (!isString(node.label)) issues.push({ message: 'label is required', path: [...path, 'label'] });
      break;
    case 'Dropdown':
    case 'CheckboxGroup':
    case 'RadioButtonsGroup':
      if (!isString(node.name)) issues.push({ message: 'name is required', path: [...path, 'name'] });
      if (!isString(node.label)) issues.push({ message: 'label is required', path: [...path, 'label'] });
      if (!isArr(node['data-source']) && !isString(node['data-source'])) {
        issues.push({ message: 'data-source is required (array or data-reference string)', path: [...path, 'data-source'] });
      }
      if (node.options) issues.push({ message: "Property 'options' is not allowed in modern Flow versions. Use 'data-source' instead.", path: [...path, 'options'] });
      if (node.type === 'Dropdown' && node['on-select-action']) validateAction(node['on-select-action'], issues, [...path, 'on-select-action']);
      break;
    case 'OptIn':
    case 'Checkbox':
      if (!isString(node.name)) issues.push({ message: 'name is required', path: [...path, 'name'] });
      if (!isString(node.label)) issues.push({ message: 'label is required', path: [...path, 'label'] });
      break;
    case 'Footer': {
      const hasRoot = node.label && node['on-click-action'];
      const hasSub = node['left-button'] || node['right-button'];
      if (!(hasRoot || hasSub)) issues.push({ message: 'Footer requires label+action OR buttons', path });
      if (hasRoot && hasSub) issues.push({ message: 'Footer cannot have both label+action AND buttons', path });
      if (node['on-click-action']) validateAction(node['on-click-action'], issues, [...path, 'on-click-action']);
      break;
    }
    case 'If':
      if (!isString(node.condition)) issues.push({ message: 'condition is required (string)', path: [...path, 'condition'] });
      if (!isArr(node.then)) issues.push({ message: 'then array is required', path: [...path, 'then'] });
      else node.then.forEach((child, i) => validateComponent(child, issues, [...path, 'then', i]));
      if (node.else) {
        if (!isArr(node.else)) issues.push({ message: 'else must be an array', path: [...path, 'else'] });
        else node.else.forEach((child, i) => validateComponent(child, issues, [...path, 'else', i]));
      }
      break;
    case 'Switch':
      if (!isArr(node.cases)) issues.push({ message: 'cases array is required', path: [...path, 'cases'] });
      else node.cases.forEach((c, i) => {
        if (!c || !isArr(c.then)) issues.push({ message: 'then array required for case', path: [...path, 'cases', i, 'then'] });
        else c.then.forEach((child, j) => validateComponent(child, issues, [...path, 'cases', i, 'then', j]));
      });
      if (node.default) {
        if (!isArr(node.default)) issues.push({ message: 'default must be an array', path: [...path, 'default'] });
        else node.default.forEach((child, i) => validateComponent(child, issues, [...path, 'default', i]));
      }
      break;
    case 'Image':
      if (!isString(node.src)) issues.push({ message: 'src is required', path: [...path, 'src'] });
      break;
    default:
      break;
  }
};

// Strict validation: mirrors StrictFlowJsonSchema. Returns issue list (empty = valid).
export const validateFlowStrict = (data) => {
  const issues = [];
  if (!data || typeof data !== 'object') return [{ message: 'Flow definition must be an object', path: [] }];
  if (!isString(data.version)) issues.push({ message: 'version is required (string)', path: ['version'] });
  if (!isArr(data.screens) || data.screens.length === 0) {
    issues.push({ message: 'screens array with at least one screen is required', path: ['screens'] });
    return issues;
  }
  const ids = new Set();
  data.screens.forEach((screen, i) => {
    const path = ['screens', i];
    if (!isString(screen.id)) issues.push({ message: 'screen id required', path: [...path, 'id'] });
    else {
      if (ids.has(screen.id)) issues.push({ message: 'Duplicate screen id', path: [...path, 'id'] });
      ids.add(screen.id);
    }
    if (!isString(screen.title)) issues.push({ message: 'screen title required', path: [...path, 'title'] });
    if (!screen.layout || typeof screen.layout !== 'object') {
      issues.push({ message: 'layout required', path: [...path, 'layout'] });
    } else {
      if (screen.layout.type !== 'SingleColumnLayout') issues.push({ message: 'Only SingleColumnLayout supported', path: [...path, 'layout', 'type'] });
      if (!isArr(screen.layout.children)) issues.push({ message: 'layout children must be an array', path: [...path, 'layout', 'children'] });
      else screen.layout.children.forEach((child, j) => validateComponent(child, issues, [...path, 'layout', 'children', j]));
    }
  });
  if (data.routing_model !== undefined && typeof data.routing_model !== 'object') {
    issues.push({ message: 'routing_model must be an object mapping screen ids to arrays', path: ['routing_model'] });
  }
  return issues;
};

export const assertFlowDraft = (definition) => {
  if (definition && typeof definition === 'object' && definition.version && !isString(definition.version)) {
    throw new ErrorHandler(400, 'Flow version must be a string');
  }
};

export const strictErrorMessage = (issues) => issues.map((i) => `${[...(i.path || [])].join(' → ')}: ${i.message}`.replace(/^: /, '')).join('; ');

// Meta compliance pass: ID sanitize, BAD-prop strip, terminal-last-only,
// footer auto-append + ${form}→${data} forwarding, routing rebuild, data-model inject.
// ponytail: assumes screens are authored in navigation order; branching flows would need routing_model traversal.
export const applyMetaCompliance = (screens, routingModel = {}) => {
  const WORD = { 0: 'ZERO', 1: 'ONE', 2: 'TWO', 3: 'THREE', 4: 'FOUR', 5: 'FIVE', 6: 'SIX', 7: 'SEVEN', 8: 'EIGHT', 9: 'NINE' };
  const sanitizeId = (id) => String(id).replace(/_?[0-9]+/g, (m) => `_${WORD[m.replace('_', '')]}`).replace(/__+/g, '_');
  const idMap = {};
  screens.forEach((s) => { const c = sanitizeId(s.id); if (c !== s.id) idMap[s.id] = c; });
  if (Object.keys(idMap).length) {
    screens.forEach((s) => { if (idMap[s.id]) s.id = idMap[s.id]; });
    const remapNav = (n) => {
      if (!n || typeof n !== 'object') return;
      for (const key of ['on-click-action', 'on-select-action']) {
        const a = n[key];
        if (a?.name === 'navigate' && a.next) {
          if (idMap[a.next.name]) a.next.name = idMap[a.next.name];
          if (!a.next.type) a.next.type = 'screen';
        }
      }
      if (Array.isArray(n.children)) n.children.forEach(remapNav);
      if (n.layout?.children) n.layout.children.forEach(remapNav);
    };
    screens.forEach(remapNav);
  }
  const BAD = { TextBody: ['textStyle'], Dropdown: ['selectionType'], CheckboxGroup: ['selectionType'], RadioButtonsGroup: ['selectionType'], TextInput: ['multiline'] };
  const NEEDS_NAME = ['Dropdown', 'CheckboxGroup', 'RadioButtonsGroup', 'TextInput', 'TextArea', 'OptIn', 'Checkbox'];
  const NEEDS_DATASOURCE = ['Dropdown', 'CheckboxGroup', 'RadioButtonsGroup'];
  let compIdx = 0;
  const fixComponent = (n) => {
    if (!n || typeof n !== 'object') return;
    (BAD[n.type] || []).forEach((p) => delete n[p]);
    if (n.textStyle !== undefined && !TEXT_STYLED.includes(n.type)) delete n.textStyle;
    if (NEEDS_NAME.includes(n.type) && typeof n.name !== 'string') {
      n.name = n.label ? String(n.label).toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 40) : `field_${compIdx++}`;
    }
    if (NEEDS_DATASOURCE.includes(n.type)) {
      if (Array.isArray(n.options) && !n['data-source']) {
        n['data-source'] = n.options.map((o) => ({ title: o.title || o.label || String(o.id), id: o.id || o.value || Math.random().toString(36).slice(2, 9) }));
      }
      delete n.options;
      if (!n['data-source']) n['data-source'] = [];
    }
    if (Array.isArray(n.children)) n.children.forEach(fixComponent);
    if (n.layout?.children) n.layout.children.forEach(fixComponent);
  };
  screens.forEach((s) => { if (s.layout?.children) s.layout.children.forEach(fixComponent); });
  screens.forEach((s, i) => {
    const isLast = i === screens.length - 1;
    if (s.success !== undefined && !isLast) delete s.success;
    s.terminal = isLast;
  });
  const collectScreenFields = (sc) => {
    const names = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (NEEDS_NAME.includes(n.type) && typeof n.name === 'string' && n.name && !names.includes(n.name)) names.push(n.name);
      for (const k of ['children', 'then', 'default']) if (Array.isArray(n[k])) n[k].forEach(walk);
      if (n.layout?.children) n.layout.children.forEach(walk);
    };
    walk(sc);
    return names;
  };
  let inherited = {};
  screens.forEach((s, i) => {
    if (!s.layout) s.layout = { type: 'SingleColumnLayout', children: [] };
    if (!Array.isArray(s.layout.children)) s.layout.children = [];
    const isLast = i === screens.length - 1;
    const forward = {};
    collectScreenFields(s).forEach((f) => { forward[f] = `\${form.${f}}`; });
    Object.entries(inherited).forEach(([f, expr]) => { if (!(f in forward)) forward[f] = expr; });
    let footer = s.layout.children.find((c) => c.type === 'Footer');
    if (!footer) {
      footer = { type: 'Footer', label: isLast ? 'Done' : 'Next' };
      s.layout.children.push(footer);
    }
    let action = footer['on-click-action'];
    if (!action || (isLast && action.name !== 'complete') || (!isLast && (action.name === 'complete' || !action.next))) {
      action = footer['on-click-action'] = isLast
        ? { name: 'complete', payload: {} }
        : { name: 'navigate', next: { name: screens[i + 1].id, type: 'screen' }, payload: {} };
    }
    if (!action.payload) action.payload = {};
    if (!isLast) {
      Object.entries(forward).forEach(([f, expr]) => {
        if (action.payload[f] === undefined) action.payload[f] = expr;
        inherited[f] = `\${data.${f}}`;
      });
    } else {
      Object.entries(forward).forEach(([f, expr]) => {
        if (action.payload[f] === undefined) action.payload[f] = expr;
      });
    }
  });
  const routing_model = buildRoutingModel(screens);
  injectScreenDataModels(screens);
  return { screens, routing_model };
};
