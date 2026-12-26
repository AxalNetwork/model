const BASE = '/api';
export async function request(path, options = {}) { return fetch(`${BASE}${path}`, options); }
export const api = {
  ask: (project, question) => request(`/research/${project}/ask`, { method: 'POST', body: JSON.stringify({ question }) }),
  decideCase: (id, body) => request(`/reviews/${id}/decision`, { method: 'POST', body: JSON.stringify(body) }),
  decideProposal: (id, decision) => request(`/agents/queue/${id}/decide`, { method: 'POST', body: JSON.stringify({ decision }) }),
};
