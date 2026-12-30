import type { Skill } from './contract.ts';

// Fixed development vocabulary for goal paraphrases. Profile free text never reaches this function.
const phrases: Record<Skill, string[]> = {
  delivery: ['ship the pilot', 'release plan', 'livrer le pilote', 'plan de livraison', 'entregar el piloto', 'plan de entrega'],
  reliability: ['incident recovery', 'recovery plan', 'service continuity', 'plan de reprise', 'continuité du service',
    'recuperación ante fallos', 'continuidad del servicio'],
  accessibility: ['screen reader', 'accessible interface', 'lecteur écran', 'interface accessible', 'lector de pantalla', 'interfaz accesible'],
  research: ['user interviews', 'customer discovery', 'entretiens utilisateurs', 'recherche utilisateur', 'entrevistas con usuarios'],
  procurement: ['supplier selection', 'vendor sourcing', 'choix de fournisseurs', 'selección de proveedores'],
  governance: ['board oversight', 'decision rights', 'supervision du conseil', 'derechos de decisión'],
  architecture: ['system design', 'integration boundaries', 'conception système', 'arquitectura de sistemas'],
};

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function goalConcepts(objective: string): Skill[] {
  const tokens = ` ${normalize(objective)} `;
  return (Object.keys(phrases) as Skill[]).filter(skill => phrases[skill].some(phrase => tokens.includes(` ${normalize(phrase)} `)));
}

export function conceptualSimilarity(concepts: Skill[], proof: ReadonlyMap<Skill, { level: number }>) {
  if (concepts.length === 0) return 0;
  const overlap = concepts.reduce((sum, skill) => sum + (proof.get(skill)?.level ?? 0), 0);
  return overlap / (3 * concepts.length);
}
