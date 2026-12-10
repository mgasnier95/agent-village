/**
 * The procedures the village ships with, and when they apply.
 *
 * They live in the library like any other procedure, so the user reads and
 * edits their text there. What is built in is WHEN they apply, without being
 * ticked anywhere:
 *
 * - « Ticket » : to the manager of a mission started from a ticket. It decides
 *   whether the request deserves a drill-me interview, and the drill-me skill
 *   is installed for it.
 * - « Livraison » : to every agent of a mission. Nobody commits or opens a PR
 *   on their own; the user does it from the village, step by step.
 *
 * A built-in the user deleted from the library simply stops applying.
 */

export const DRILL_SKILL = 'drill-me';
export const PR_SKILL = 'uhike-pr-writer';

export const TICKET_PROCEDURE_ID = 'builtin-ticket-drill';
export const DELIVERY_PROCEDURE_ID = 'builtin-delivery';

export const BUILTIN_PROCEDURES = [
	{
		id: TICKET_PROCEDURE_ID,
		name: 'Ticket : cadrer avec drill-me si besoin',
		description:
			'Appliquée automatiquement aux missions lancées depuis un ticket : une interview drill-me avant de coder, seulement quand la demande le justifie.',
		body: [
			'Cette mission part d’un ticket. Avant de faire coder quoi que ce soit, juge sa taille à partir du ticket et du code :',
			'',
			'- **Petite demande** (bug clair, texte, style, configuration, 1 à 5 fichiers, rien d’ambigu) : pas d’interview. Dis en une ligne pourquoi tu passes directement au développement, puis lance-le.',
			`- **Demande plus grosse ou floue** (nouvel écran, nouvelle action, modèle de données, plusieurs étapes, choix à trancher) : utilise le skill ${DRILL_SKILL} avec l’utilisateur, ici, une question à la fois. Lance le développement seulement quand les décisions sont prises et le plan validé par l’utilisateur.`,
			'- **En cas de doute** : demande à l’utilisateur, en une seule question, s’il veut l’interview.',
		].join('\n'),
	},
	{
		id: DELIVERY_PROCEDURE_ID,
		name: 'Livraison : commit et PR validés dans le village',
		description:
			'Appliquée automatiquement à toutes les missions : l’utilisateur relit le diff, puis valide le commit et la PR dans le village.',
		body: [
			'- Ne fais aucun commit, aucun push et n’ouvre aucune PR toi-même, sauf si l’utilisateur te le demande explicitement dans la conversation.',
			'- Quand le travail est fini, termine par un résumé court : ce qui a changé, ce qu’il reste à vérifier. Puis arrête-toi.',
			`- L’utilisateur relit les modifications dans le village et clique sur « J’ai fini » : le village propose le message de commit, puis la PR rédigée avec le skill ${PR_SKILL}, et l’utilisateur valide chaque étape.`,
		].join('\n'),
	},
];

/** Put the built-ins in the library, once each. */
export function seedBuiltins(db) {
	for (const p of BUILTIN_PROCEDURES) db.seedProcedure?.(p);
}

/** A mission started from a ticket: its brief carries the ticket's link. */
export function isTicketMission(mission) {
	return /^Ticket : https?:\/\/\S+$/m.test(String(mission?.text ?? mission ?? ''));
}

/**
 * The built-in procedures that apply to one member, with their current text.
 *
 * `already` holds the ids the member gets anyway — ticked on its society or
 * project — so a procedure never appears twice in a prompt.
 */
export function autoProcedures(db, mission, { role = 'manager', already = new Set() } = {}) {
	if (!mission || !db?.procedure) return [];
	const ids = [DELIVERY_PROCEDURE_ID];
	if (role !== 'dev' && isTicketMission(mission)) ids.unshift(TICKET_PROCEDURE_ID);
	return ids
		.filter((id) => !already.has(id))
		.map((id) => db.procedure(id))
		.filter((p) => p && String(p.body ?? '').trim());
}

/** Those procedures as a block of a system prompt. */
export function autoBlock(procedures) {
	if (!procedures.length) return '';
	return [
		'',
		'PROCÉDURES DU VILLAGE (à respecter strictement) :',
		procedures.map((p) => `## ${p.name}\n${String(p.body).trim()}`).join('\n\n'),
	].join('\n');
}
