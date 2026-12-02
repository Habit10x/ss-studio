// Fetch wrapper for the {ok, data, error} envelope.
export class ApiError extends Error {
  constructor(status, err) {
    super(err?.message || `Request failed (${status})`);
    this.status = status;
    this.code = err?.code;
    this.field = err?.field;
    this.details = err?.details;
  }
}

// Who is using this browser: a name typed once, kept here, and sent with every request so the server can tag the videos
// this person makes and render them only on this person's own computers. (A trusted-team label, not a login.)
export const hasChosenPerson = () => { try { return localStorage.getItem('ss_person') !== null; } catch { return true; } };
export const getPerson = () => { try { return localStorage.getItem('ss_person') || ''; } catch { return ''; } };
export const setPerson = (name) => { try { localStorage.setItem('ss_person', String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40)); } catch { /* storage blocked */ } };

/** Address of a finished video for the player (inline) or the Download link: plain browser requests cannot send the person header. */
export const outputUrl = (jobId, inline = false) => `/api/jobs/${jobId}/output?${inline ? 'inline=1&' : ''}person=${encodeURIComponent(getPerson())}`;

async function request(method, path, { body, form } = {}) {
  const init = { method, headers: {} };
  const who = getPerson();
  if (who) init.headers['x-studio-person'] = encodeURIComponent(who);
  if (form) init.body = form;
  else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(path, init); } catch { throw new ApiError(0, { message: 'Cannot reach the Studio server. Is it still running?' }); }
  return res;
}

export async function api(method, path, body) {
  const res = await request(method, path, { body });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  if (res.status === 401 && json?.error?.code === 'UNAUTHENTICATED') { location.href = '/login'; throw new ApiError(401, json.error); }
  if (!res.ok || !json?.ok) throw new ApiError(res.status, json?.error);
  return json.data;
}
export const get = (p) => api('GET', p);
export const post = (p, b) => api('POST', p, b ?? {});
export const put = (p, b) => api('PUT', p, b);
export const del = (p) => api('DELETE', p);

export async function upload(path, file, fields = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) form.append(k, String(v));
  form.append('file', file, file.name);
  const res = await request('POST', path, { form });
  let json = null;
  try { json = await res.json(); } catch { /* not json */ }
  if (!res.ok || !json?.ok) throw new ApiError(res.status, json?.error);
  return json.data;
}

/** Exact export-pipeline frame: returns { url (blob), warnings[], frame }. */
export async function previewFrame(body) {
  const res = await request('POST', '/api/preview/frame', { body });
  if (!res.ok) {
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    throw new ApiError(res.status, json?.error);
  }
  let warnings = [];
  try { warnings = JSON.parse(decodeURIComponent(res.headers.get('X-Studio-Warnings') || '[]')); } catch { /* ignore */ }
  return { url: URL.createObjectURL(await res.blob()), warnings, frame: Number(res.headers.get('X-Studio-Frame')) };
}

export const errMsg = (e) => (e instanceof ApiError && e.details?.length ? `${e.message}` : e?.message || String(e));
