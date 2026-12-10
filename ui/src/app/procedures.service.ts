/**
 * The procedure library, shared by its own view and the society settings
 * that choose from it: one list, reloaded after every change.
 */
import { Injectable, inject, signal } from '@angular/core';
import type { Procedure, ProcedureListReply, Reply } from './protocol';
import { VillageService } from './village.service';

/** The daemon's cap: a procedure goes into every agent's system prompt. */
export const PROCEDURE_MAX = 100_000;

/** Starting points, so the first procedure is not a blank page. */
export const PROCEDURE_EXAMPLES: Procedure[] = [
  {
    name: 'Commits et branches',
    description: 'Le format des commits et ce qu’on ne pousse jamais seul.',
    body: [
      '- Messages de commit en français, au format conventionnel : `feat: …`, `fix: …`, `refactor: …`.',
      '- Un commit par changement logique ; pas de commit « wip ».',
      '- Ne jamais pousser, ni ouvrir de PR, sans que l’utilisateur le demande.',
      '- Ne jamais réécrire l’historique d’une branche partagée (pas de force push).',
    ].join('\n'),
  },
  {
    name: 'Avant de rendre la main',
    description: 'Ce qui doit passer avant de dire « terminé ».',
    body: [
      '1. Lancer le lint et corriger ce qui est signalé.',
      '2. Lancer les tests du projet : ils passent tous, ou l’échec est expliqué.',
      '3. Relire son diff : pas de code mort, pas de console.log, pas de secret.',
      '4. Résumer en trois lignes ce qui a changé et ce qui reste à vérifier.',
    ].join('\n'),
  },
  {
    name: 'Corriger un bug',
    description: 'Reproduire, tester, puis corriger.',
    body: [
      '- Reproduire le bug et noter les étapes avant de toucher au code.',
      '- Écrire d’abord un test qui échoue à cause du bug.',
      '- Corriger la cause, pas le symptôme ; le test passe ensuite.',
      '- Si la cause est ailleurs que prévu, le dire avant d’élargir le changement.',
    ].join('\n'),
  },
];

@Injectable({ providedIn: 'root' })
export class ProceduresService {
  private readonly village = inject(VillageService);

  readonly list = signal<Procedure[]>([]);
  readonly loaded = signal(false);
  /** What the library view should open: a procedure's id, or 'new'. */
  readonly focus = signal<string | null>(null);

  async load(): Promise<void> {
    const r = await this.village.send<ProcedureListReply>({ type: 'procedure:list' });
    if (r.ok) this.list.set(r.procedures ?? []);
    this.loaded.set(true);
  }

  async save(procedure: Procedure): Promise<ProcedureListReply> {
    const r = await this.village.send<ProcedureListReply>({ type: 'procedure:save', procedure });
    if (r.ok) await this.load();
    return r;
  }

  async remove(id: string): Promise<Reply> {
    const r = await this.village.send({ type: 'procedure:remove', id });
    if (r.ok) await this.load();
    return r;
  }
}
