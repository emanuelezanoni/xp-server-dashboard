import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import yaml from 'js-yaml';
import { normalizeConfig } from '../src/config-store.js';

async function text(file) { return readFile(new URL(`../${file}`, import.meta.url), 'utf8'); }

const compose = yaml.load(await text('docker-compose.yml'));
assert.ok(compose.services?.['xp-server-dashboard'], 'compose service missing');
const service = compose.services['xp-server-dashboard'];
assert.deepEqual(service.ports, ['${DASHBOARD_BIND:-127.0.0.1}:8088:8080'], 'compose must default-bind to localhost');
assert.ok(!JSON.stringify(service.volumes || []).includes('docker.sock'), 'compose must not mount Docker socket');
assert.ok(String(service.environment?.AUTH_PASSWORD).includes('AUTH_PASSWORD'), 'compose should read auth password from environment');
assert.equal(service.environment?.ALLOW_UNAUTHENTICATED_WRITES, '${ALLOW_UNAUTHENTICATED_WRITES:-false}', 'compose should default unauthenticated writes off');
assert.equal(service.environment?.SERVICES_CONFIG, '/app/config/${SERVICES_FILE:-services.local.yaml}', 'compose config path mismatch');

assert.match(String(service.user), /DASHBOARD_UID/, 'compose should run as a configurable uid matching the config volume');
assert.equal(service.environment?.HOST, '0.0.0.0', 'container must listen on all interfaces; host exposure is controlled by the port mapping');

const proxyService = compose.services?.['docker-proxy'];
assert.ok(proxyService, 'compose should offer the optional docker-proxy service');
assert.deepEqual(proxyService.profiles, ['docker'], 'docker-proxy must be opt-in via profile');
assertReadOnlyDockerProxy(proxyService, 'compose');

const deploy = yaml.load(await text('deploy/docker-compose.yml'));
const deployDashboard = deploy.services?.['xp-dashboard'];
assert.ok(deployDashboard, 'deploy compose dashboard service missing');
assert.ok(!JSON.stringify(deployDashboard.volumes || []).includes('docker.sock'), 'deploy dashboard must not mount Docker socket');
assert.equal(deployDashboard.environment?.DOCKER_HOST, 'tcp://docker-proxy:2375', 'deploy dashboard should talk to the socket proxy');
assertReadOnlyDockerProxy(deploy.services['docker-proxy'], 'deploy compose');
assert.ok(!deploy.services['docker-proxy'].ports, 'docker-proxy must not publish ports');

function assertReadOnlyDockerProxy(proxy, where) {
  assert.equal(String(proxy.environment?.POST), '0', `${where}: docker-proxy must refuse writes`);
  assert.equal(String(proxy.environment?.CONTAINERS), '1', `${where}: docker-proxy must allow container listing`);
  for (const forbidden of ['EXEC', 'IMAGES', 'NETWORKS', 'VOLUMES', 'SECRETS', 'BUILD', 'ALLOW_START', 'ALLOW_STOP', 'ALLOW_RESTARTS']) {
    assert.ok(!proxy.environment?.[forbidden] || String(proxy.environment[forbidden]) === '0', `${where}: docker-proxy must not enable ${forbidden}`);
  }
  assert.ok((proxy.volumes || []).every((volume) => !volume.includes('docker.sock') || volume.endsWith(':ro')), `${where}: socket mount must be read-only`);
}

const override = yaml.load(await text('docker-compose.override.example.yml'));
assert.ok(override.services?.['xp-server-dashboard'], 'override example service missing');
assert.ok(!JSON.stringify(override).includes('docker.sock'), 'override example must not mount Docker socket');

const exampleConfig = yaml.load(await text('config/services.example.yaml'));
const normalized = normalizeConfig(exampleConfig);
assert.ok(normalized.services.length >= 3, 'example config should include multiple demo services');
assert.ok(normalized.services.every((service) => service.url.includes('example.internal') || service.url.includes('host.docker.internal')), 'example config should not contain real service targets');

const envExample = await text('.env.example');
assert.match(envExample, /DASHBOARD_BIND=127\.0\.0\.1/, '.env example should bind locally by default');
assert.ok(!envExample.split('\n').some((line) => /^\s*DASHBOARD_BIND=0\.0\.0\.0/.test(line)), '.env example should not default/recommend public bind');
assert.match(envExample, /AUTH_PASSWORD=change-me-long-random-password/, '.env example should contain placeholder auth only');

const dockerfile = await text('Dockerfile');
assert.match(dockerfile, /USER node/, 'Dockerfile should run as node user');
assert.match(dockerfile, /ulimit -c 0; exec node src\/server\.js/, 'Dockerfile must disable core dumps (they would fill the mounted config folder)');
assert.match(dockerfile, /HEALTHCHECK/, 'Dockerfile should define a healthcheck');
assert.match(dockerfile, /npm ci/, 'Dockerfile should install from the lockfile');
assert.ok(!/COPY config\/services\.example\.yaml \.\/config\//.test(dockerfile), 'Dockerfile must not bake the catalog into the mounted config path');
assert.ok(!dockerfile.includes('docker.sock'), 'Dockerfile must not reference Docker socket');
assert.ok(!dockerfile.includes('apk add docker'), 'Dockerfile must not install Docker');

console.log('static-validate ok');
