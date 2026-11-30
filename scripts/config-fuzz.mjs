import assert from 'node:assert/strict';
import { normalizeConfig, normalizeService, publicService } from '../src/config-store.js';

function mustThrow(fn, pattern, label) {
  assert.throws(fn, pattern, label);
}

function mustNotThrow(fn, label) {
  assert.doesNotThrow(fn, label);
}

const validService = {
  id: 'grafana',
  name: 'Grafana',
  url: 'http://example.internal:3000/',
  proxy: true,
  path: '/proxy/grafana',
  category: 'Observability',
  icon: 'chart',
  accent: '#123abc',
};

const normalized = normalizeService(validService);
assert.equal(normalized.url, 'http://example.internal:3000', 'normalization should strip trailing slash');
assert.equal(normalized.path, '/proxy/grafana/', 'normalization should add proxy path slash');
assert.equal(normalized.icon, '', 'legacy bare glyph names mean automatic');
assert.equal(normalizeService({ ...validService, icon: 'emoji:chart' }).icon, 'emoji:chart', 'forced emoji survives');
assert.equal(normalizeService({ ...validService, icon: 'emoji:nope' }).icon, '', 'unknown emoji falls back to automatic');
assert.equal(normalizeService({ ...validService, icon: '' }).icon, '', 'empty icon stays automatic');
assert.equal(normalizeService({ ...validService, icon: 'sonarr' }).icon, 'sonarr', 'logo slug survives');
assert.equal(normalized.accent, '#123abc', 'valid accent should survive');
assert.ok(!('url' in publicService(normalized)), 'public service shape must not expose upstream URL');

const credentialUrl = normalizeService({ ...validService, url: 'http://user:pass@example.internal:3000/path/' });
assert.equal(credentialUrl.url, 'http://example.internal:3000/path', 'credentials must be stripped from URLs');

const cases = [
  ['bad id uppercase', { ...validService, id: 'Bad' }, /Invalid service id/],
  ['bad id underscore', { ...validService, id: 'bad_id' }, /Invalid service id/],
  ['missing name', { ...validService, name: '' }, /Missing required field: name/],
  ['ftp url', { ...validService, url: 'ftp://example.internal' }, /must use http\/https/],
  ['file url', { ...validService, url: 'file:///etc/passwd' }, /must use http\/https/],
  ['bad url', { ...validService, url: 'not a url' }, /Invalid URL/],
  ['reserved api path', { ...validService, path: '/api/grafana' }, /reserved prefix/],
  ['reserved assets path', { ...validService, path: '/assets/grafana' }, /reserved prefix/],
  ['root proxy path', { ...validService, path: '/' }, /Unsafe proxy path/],
  ['path traversal', { ...validService, path: '/proxy/../grafana' }, /Unsafe proxy path/],
  ['windows slash path', { ...validService, path: '/proxy\\grafana' }, /Unsafe proxy path/],
  ['bad status path', { ...validService, statusPath: '../health' }, /Unsafe statusPath/],
];

for (const [label, service, pattern] of cases) mustThrow(() => normalizeService(service), pattern, label);

mustThrow(() => normalizeConfig({ services: [validService, { ...validService }] }), /Duplicate service id/, 'duplicate ids rejected');
mustThrow(() => normalizeConfig({ services: [validService, { ...validService, id: 'loki', path: '/proxy/grafana/' }] }), /Duplicate proxy path/, 'duplicate proxy paths rejected');
mustNotThrow(() => normalizeConfig({ services: [validService, { ...validService, id: 'loki', proxy: false, path: '/proxy/grafana/' }] }), 'duplicate paths allowed for non-proxied services');

for (let index = 0; index < 50; index += 1) {
  const id = `svc-${index}`;
  const service = normalizeService({ id, name: `Service ${index}`, url: `http://10.0.0.${(index % 250) + 1}:${8000 + index}`, proxy: index % 2 === 0 });
  assert.equal(service.id, id);
  assert.equal(service.path, `/proxy/${id}/`);
  assert.equal(service.category, 'Services');
}

console.log('config-fuzz ok');
