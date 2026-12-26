import { api } from '../lib/api.js';
export function AskPage({ project }) {
  const send = () => api.ask(project, 'Which sources changed?');
  return <button onClick={send}>Ask</button>;
}
