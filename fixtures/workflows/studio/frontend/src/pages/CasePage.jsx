import { api } from '../lib/api.js';
export function CasePage({ id, requestId }) {
  const accept = () => api.decideCase(id, { kind: 'accept', request_id: requestId });
  return <button onClick={accept}>Accept</button>;
}
