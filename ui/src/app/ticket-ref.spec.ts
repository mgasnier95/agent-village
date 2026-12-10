import { describe, expect, it } from 'vitest';
import { ticketRef } from './society-panel';

describe('la branche d’un ticket', () => {
  it('trouve un numéro Azure, et pas un numéro qui le contient', () => {
    const r = ticketRef('#4757');
    for (const ok of ['feature/4757-historique', 'bugfix/AB4757', 'AB#4757', 'fix/ab-4757', '4757']) expect(r.test(ok)).toBe(true);
    for (const no of ['feature/14757-x', 'feature/47570', 'main']) expect(r.test(no)).toBe(false);
  });

  it('trouve une clé Jira, sans confondre APP-12 et APP-123', () => {
    const r = ticketRef('APP-12');
    for (const ok of ['feature/APP-12-paiement', 'app-12', 'bugfix/app-12']) expect(r.test(ok)).toBe(true);
    for (const no of ['feature/APP-123', 'XAPP-12-x']) expect(r.test(no)).toBe(false);
  });
});
