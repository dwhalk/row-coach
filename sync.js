// GitHub sync through the REST "contents" API.
// Sessions go to sessions/<id>.json. The plan is read from plans/current.json.

const API = 'https://api.github.com';

export const syncConfigured = (cfg) => !!(cfg.ghOwner && cfg.ghRepo && cfg.ghToken);

function headers(cfg, accept = 'application/vnd.github+json') {
  return {
    Authorization: `Bearer ${cfg.ghToken}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function fileUrl(cfg, path) {
  return `${API}/repos/${encodeURIComponent(cfg.ghOwner)}/${encodeURIComponent(cfg.ghRepo)}/contents/${path}`;
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function putFile(cfg, path, content, message) {
  const url = fileUrl(cfg, path);
  const branch = cfg.ghBranch || 'main';
  let sha;
  const existing = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers: headers(cfg), cache: 'no-store' });
  if (existing.ok) sha = (await existing.json()).sha;
  else if (existing.status !== 404) throw new Error(`GitHub ${existing.status}: ${(await existing.text()).slice(0, 200)}`);

  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...headers(cfg), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: toBase64(content), branch, ...(sha ? { sha } : {}) }),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

// Returns the file's text, or null if it doesn't exist.
export async function getFile(cfg, path) {
  const branch = cfg.ghBranch || 'main';
  const res = await fetch(`${fileUrl(cfg, path)}?ref=${encodeURIComponent(branch)}`, {
    headers: headers(cfg, 'application/vnd.github.raw+json'),
    cache: 'no-store',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.text();
}

export async function pushSession(cfg, session) {
  const { synced, ...data } = session;
  await putFile(cfg, `sessions/${session.id}.json`, JSON.stringify(data, null, 1), `Session ${session.id}`);
}

export async function pullPlan(cfg) {
  const text = await getFile(cfg, 'plans/current.json');
  if (text == null) throw new Error('plans/current.json not found in the repo');
  return JSON.parse(text);
}
