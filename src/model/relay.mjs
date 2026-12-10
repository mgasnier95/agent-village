/**
 * The relay — telling a manager what its devs did (rfc-societes-multi-projets §3.3).
 *
 * Watches the world the daemon already rebuilds every second. When a dev ENDS
 * A TURN, or becomes BLOCKED, one line is queued for its mission's manager:
 *
 *   [dev back] terminé : ajout de l'endpoint /orders, tests OK
 *   [dev front] bloqué : demande une autorisation
 *
 * DELIVERY IS THE DELICATE PART. Text typed into a manager's terminal goes to
 * whatever is on its screen. While a permission prompt is up, it would ANSWER
 * the prompt; mid-turn it would be a queued interruption. So a queue is only
 * delivered when the manager's own turn has ended and nothing blocks it — and
 * then in one paste, however many lines piled up.
 *
 * Pure apart from the `deliver` callback, so it can be tested on fake worlds.
 */

const clip = (s, n) => {
	const t = String(s ?? '').replace(/\s+/g, ' ').trim();
	return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** How much of a dev's last answer is passed on. The manager can always ask. */
export const SUMMARY_CHARS = 600;

export function createRelay({ deliver, canDeliver = () => true, log = () => {} } = {}) {
	/** devId → { turnEnded, blockerHash } as last seen. */
	const seen = new Map();
	/** managerId → lines waiting. */
	const queues = new Map();
	/** managerId → the manager's lastAt when we last delivered to it. */
	const deliveredAt = new Map();

	const enqueue = (managerId, line) => {
		const q = queues.get(managerId) ?? [];
		q.push(line);
		queues.set(managerId, q);
	};

	/** Find what changed for every dev, then try to deliver. */
	function observe(world) {
		const live = new Set();
		for (const s of world?.societies ?? []) {
			const byMission = new Map();
			for (const m of s.managers ?? []) {
				const list = byMission.get(m.missionId) ?? [];
				list.push(m);
				byMission.set(m.missionId, list);
			}

			for (const members of byMission.values()) {
				const manager = members.find((m) => m.role === 'manager' && !m.projectId);
				for (const dev of members) {
					if (dev.role !== 'dev') continue;
					live.add(dev.id);
					const prev = seen.get(dev.id);
					const now = { turnEnded: Boolean(dev.turnEnded), blockerHash: dev.blocker?.hash ?? null };
					seen.set(dev.id, now);
					// First sight sets the baseline: a dev that was already done
					// when the daemon started is not news.
					if (!prev || !manager) continue;

					const who = `[dev ${dev.folder ?? dev.projectName ?? dev.id}]`;
					if (now.turnEnded && !prev.turnEnded) {
						enqueue(manager.id, `${who} terminé : ${clip(dev.lastText, SUMMARY_CHARS) || '(pas de résumé)'}`);
					}
					if (now.blockerHash && now.blockerHash !== prev.blockerHash) {
						enqueue(manager.id, `${who} bloqué : ${clip(dev.blocker?.label, 200)} — l’utilisateur doit répondre dans son terminal`);
					}
				}

				if (manager) flush(manager);
			}
		}
		for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
	}

	/**
	 * Deliver a manager's queue if — and only if — it is listening.
	 *
	 * `lastAt` guards against delivering twice into the same pause: right after
	 * a paste, the transcript has not recorded the new prompt yet and the turn
	 * still reads as ended. Waiting for the transcript to move is what tells us
	 * the previous delivery was taken.
	 */
	function flush(manager) {
		const q = queues.get(manager.id);
		if (!q?.length) return false;
		if (!manager.turnEnded || manager.blocker || manager.state === 'blocked') return false;
		if (deliveredAt.has(manager.id) && deliveredAt.get(manager.id) === (manager.lastAt ?? null)) return false;
		if (!canDeliver(manager.id)) return false;

		const text = q.join('\n');
		if (!deliver(manager.id, text)) return false;
		queues.delete(manager.id);
		deliveredAt.set(manager.id, manager.lastAt ?? null);
		log(`relais → manager ${manager.id} : ${q.length} message(s)`);
		return true;
	}

	return {
		observe,
		pending: (managerId) => [...(queues.get(managerId) ?? [])],
		forget(managerId) {
			queues.delete(managerId);
			deliveredAt.delete(managerId);
		},
	};
}
