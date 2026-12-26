import { api } from '../lib/api.js';
export function ApprovalsPage({ id }) {
  const accept = () => api.decideProposal(id, 'accept');
  return <button onClick={accept}>Accept</button>;
}
