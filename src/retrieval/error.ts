import { AxalError } from '#shared';

/** Something was refused. Messages are fixed text and never quote a source. */
export class RetrievalError extends AxalError {
  constructor(message: string) { super('RETRIEVAL_REFUSED', message); this.name = 'RetrievalError'; }
}
