import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import YAML from 'yaml';

const EXPRESSION = Symbol('dsh-expression');
const DEFAULT_RETRY_STATUSES = [401, 403, 408, 429, 500, 502, 503, 504];

function profileDirectory() {
  return process.env.MODEL_POOL_DSH_PROFILE_DIR || process.env.DSH_PROFILE_DIR ||
    path.join(os.homedir(), '.dsh', 'profiles', 'desktop');
}

function credentialsPath() {
  return process.env.MODEL_POOL_DSH_CREDENTIALS_PATH ||
    path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.credentials.yaml');
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !value[EXPRESSION];
}

async function readYaml(file, optional = false) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw new Error('Cannot read DSH configuration or credential source.');
  }
  try {
    // DSH expressions are configuration code. Recognize their tag but never execute it.
    const doc = YAML.parseDocument(text, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => ({ [EXPRESSION]: true }) }],
      uniqueKeys: true,
    });
    if (doc.errors.length) throw new Error('Invalid YAML');
    return doc.toJS({ maxAliasCount: 100 });
  } catch {
    // YAML diagnostics may quote a line containing credentials; do not propagate them.
    throw new Error('Cannot parse DSH configuration or credential source.');
  }
}

function rowsFrom(document) {
  if (!Array.isArray(document)) return [];
  const rows = [];
  for (const item of document) {
    if (!object(item)) continue;
    if (typeof item.name === 'string') rows.push(item);
    if (Array.isArray(item.insert)) rows.push(...rowsFrom(item.insert));
  }
  return rows;
}

async function loadProviders() {
  const directory = profileDirectory();
  const documents = await Promise.all([
    readYaml(path.join(directory, 'cordis.yml'), true),
    readYaml(path.join(directory, 'cordis.patch.yml'), true),
  ]);
  if (documents.every(document => document === undefined)) {
    throw new Error('DSH profile configuration was not found.');
  }
  const rows = documents.flatMap(rowsFrom);
  // A patch row with the same id replaces its earlier row, including disabled rows.
  const merged = [];
  const positions = new Map();
  for (const row of rows) {
    if (typeof row.id === 'string' && positions.has(row.id)) merged[positions.get(row.id)] = row;
    else {
      if (typeof row.id === 'string') positions.set(row.id, merged.length);
      merged.push(row);
    }
  }
  const providers = new Map();
  for (const row of merged) {
    if (row.disabled === true || row.enabled === false || !object(row.config)) continue;
    if (row.name === '@deepseek-ai/dsh-llm-pi-ai' && object(row.config.providers)) {
      for (const [id, config] of Object.entries(row.config.providers)) {
        if (object(config)) providers.set(id, config);
      }
    }
    if (row.name === '@deepseek-ai/dsh-llm-pi-ai/provider' && typeof row.config.provider === 'string') {
      providers.set(row.config.provider, row.config);
    }
  }
  return providers;
}

function protocolFor(config) {
  if (config.api === 'openai-responses') return 'responses';
  if (config.api === 'openai-completions') return 'chat';
  return undefined;
}

export async function importDshSites() {
  const providers = await loadProviders();
  const sites = [];
  for (const [id, config] of providers) {
    const protocol = protocolFor(config);
    if (!protocol || typeof config.baseURL !== 'string') continue;
    let endpoint;
    try { endpoint = new URL(config.baseURL); } catch { continue; }
    // URL credentials and query strings must never cross the UI boundary.
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) continue;
    const models = Array.isArray(config.models)
      ? config.models.filter(object).map(model => model.id).filter(id => typeof id === 'string' && id.length)
      : [];
    if (!models.length) continue;
    sites.push({
      id: `dsh-${id}`, name: typeof config.displayName === 'string' ? config.displayName : id,
      sourceProviderId: id, baseURL: config.baseURL, protocol, enabled: true,
      models: [...new Set(models)],
      credentialRef: typeof config.apiKeyEnv === 'string' ? config.apiKeyEnv : '',
      headers: {}, timeoutMs: 60000, firstOutputTimeoutMs: 90000, maxConcurrency: 10, rpm: 0, cooldownMs: 30000,
      retryStatuses: [...DEFAULT_RETRY_STATUSES], bodyOverrides: {},
    });
  }
  return sites;
}

export async function resolveCredential(ref) {
  if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
    throw new Error('Invalid credential reference.');
  }
  const document = await readYaml(credentialsPath(), true);
  if (document !== undefined && (!object(document) || document.version !== 1 || !object(document.refs ?? {}))) {
    throw new Error('Unsupported DSH credential document.');
  }
  const stored = document?.refs?.[ref];
  const value = typeof stored === 'string' && stored.length ? stored : process.env[ref];
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const normalized = value.trim();
  if (/[\r\n\u0000]/.test(normalized)) throw new Error('Credential cannot be used as an HTTP header.');
  return normalized;
}

export async function resolveSiteAuth(site) {
  let configuredHeaders = site?.headers;
  let ref = site?.credentialRef;
  if (site?.sourceProviderId) {
    const provider = (await loadProviders()).get(site.sourceProviderId);
    if (!provider) throw new Error('The source DSH provider no longer exists.');
    if (provider.headers !== undefined && !object(provider.headers)) {
      throw new Error('The source provider headers require unsupported dynamic configuration.');
    }
    configuredHeaders = provider.headers;
    ref = provider.apiKeyEnv;
    if (ref !== undefined && typeof ref !== 'string') {
      throw new Error('The source provider credential requires unsupported dynamic configuration.');
    }
  }
  const headers = {};
  if (object(configuredHeaders)) {
    for (const [name, value] of Object.entries(configuredHeaders)) {
      if (typeof value !== 'string') throw new Error('Unsupported provider header value.');
      // Validate without surfacing native errors that can echo a secret header value.
      try { new Headers({ [name]: value }); }
      catch { throw new Error('Invalid provider HTTP header.'); }
      if (['host', 'content-length', 'connection', 'transfer-encoding'].includes(name.toLowerCase())) continue;
      headers[name] = value;
    }
  }
  if (ref) {
    const key = await resolveCredential(ref);
    if (!key) throw new Error('The configured credential reference has no value.');
    for (const name of Object.keys(headers)) if (name.toLowerCase() === 'authorization') delete headers[name];
    headers.Authorization = `Bearer ${key}`;
  }
  return { headers };
}
