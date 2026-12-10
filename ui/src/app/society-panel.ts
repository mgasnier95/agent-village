/**
 * Everything you do to a society, reachable from the map
 * (rfc-societes-multi-projets §5).
 *
 * A society is a group of projects. From here you rename it, add, move or
 * remove its projects, choose what its managers and each project's devs are
 * hired with, hire a manager on a chosen set of projects, and follow each
 * mission — its manager, its devs, and a dev to add on any project.
 *
 * Selections: the SOCIETY's list goes to its managers, a PROJECT's to the devs
 * working in it. They are edited in one place, with a target picker, because
 * they are the same decision asked of different people.
 */
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { OpenFolderComponent } from './open-folder';
import { PreviewComponent } from './preview';
import type {
  AddSocietyReply,
  AgentListReply,
  AgentTemplate,
  HireReply,
  Manager,
  Mission,
  PickFolderReply,
  Project,
  Reply,
  SkillListReply,
  SkillTemplate,
  Society,
} from './protocol';
import { VillageService } from './village.service';
import { TicketPickerComponent } from './ticket-picker';
import { IconComponent } from './icon';
import { TicketsService, titleFromTicket } from './tickets.service';
import { missionTitle } from './pixel/layout';
import type { BranchOption, BranchesReply, HistoryEntry, Ticket } from './protocol';
import { ago } from './tickets-view';
import { ProceduresService } from './procedures.service';

/** `'society'`, or a project id. */
type SelectionTarget = string;

@Component({
  selector: 'app-society-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [OpenFolderComponent, PreviewComponent, TicketPickerComponent, IconComponent],
  host: { class: 'sp-panel', '[style.width.px]': 'width()' },
  template: `
    <!-- Drag the left edge to widen or narrow the panel; double-click goes back to the default. -->
    <div
      class="sp-split"
      title="tirer pour agrandir ou réduire · double-clic : taille normale"
      (pointerdown)="startResize($event)"
      (dblclick)="resetWidth()"
    ></div>
    <header class="so-head">
      <div class="so-title">
        @if (renaming()) {
          <input
            #nameInput
            class="so-name-input"
            [value]="society().name"
            (keydown.enter)="saveName(nameInput.value)"
            (keydown.escape)="renaming.set(false)"
            (blur)="saveName(nameInput.value)"
            autofocus
          />
        } @else {
          <h2 title="Cliquer pour renommer" (click)="renaming.set(true)">{{ society().name }}</h2>
        }
        <p class="so-sub">
          {{ plural(society().projects.length, 'projet') }} · {{ plural(society().missions.length, 'mission') }}
        </p>
      </div>
      <button class="so-close" type="button" title="Fermer" (click)="close.emit()">✕</button>
    </header>

    <nav class="so-tabs" role="tablist">
      @for (t of tabs; track t.id) {
        <button
          type="button"
          role="tab"
          [class.on]="tab() === t.id"
          [attr.aria-selected]="tab() === t.id"
          (click)="openTab(t.id)"
        >
          {{ t.label }}
          @if (t.id === 'missions' && society().missions.length) { <span class="so-count">{{ society().missions.length }}</span> }
          @if (t.id === 'projects') { <span class="so-count">{{ society().projects.length }}</span> }
        </button>
      }
    </nav>

    <div class="so-body">
      <!-- ===================================================== missions -->
      @if (tab() === 'missions') {
        @if (!society().projects.length) {
          <div class="so-empty">
            <p>Cette société n’a encore aucun projet.</p>
            <button type="button" class="so-btn primary" (click)="tab.set('projects')">Ajouter un projet</button>
          </div>
        } @else {
          @if (!composing()) {
            <div class="so-newmission">
              <button type="button" class="so-btn primary" (click)="composing.set(true)">＋ Nouvelle mission</button>
              <button type="button" class="so-btn" (click)="composing.set(true); pickingTicket.set(true)" title="Partir d’un ticket Azure DevOps ou Jira">
                Depuis un ticket
              </button>
            </div>
          } @else {
            <form
              class="so-card so-compose"
              [class.dropping]="dropping()"
              (submit)="submit($event)"
              (dragover)="onDragOver($event)"
              (dragleave)="dropping.set(false)"
              (drop)="onDrop($event)"
            >
              <!-- A mission can start from a ticket: its title, link and description become the brief. -->
              @if (fromTicket(); as t) {
                <div class="so-ticket">
                  <span class="so-ticket-key">{{ t.key }}</span>
                  <span class="so-ticket-title">{{ t.title }}</span>
                  <a class="so-ticket-open" [href]="t.url" target="_blank" rel="noopener" [title]="'Ouvrir ' + t.key + ' dans ' + (t.url.includes('atlassian') ? 'Jira' : 'le navigateur')">
                    <app-icon name="external" [size]="12" /> Voir le ticket
                  </a>
                  <button type="button" class="so-ticket-x" title="Ne plus partir de ce ticket" (click)="dropTicket()">✕</button>
                </div>
              } @else if (briefing()) {
                <p class="so-hint"><span class="tk-spin"></span> Lecture du ticket…</p>
              } @else if (pickingTicket()) {
                <div class="so-ticket-pick">
                  <div class="so-ticket-pick-head">
                    <span class="so-label">Partir d’un ticket</span>
                    <button type="button" class="so-link" (click)="pickingTicket.set(false)">Écrire à la main</button>
                  </div>
                  <app-ticket-picker action="Choisir" [taken]="takenTickets()" (pick)="useTicket($event.ticket, $event.brief)" (connect)="openTickets.emit()" />
                </div>
              } @else {
                <button type="button" class="so-link so-from-ticket" (click)="pickingTicket.set(true)"><app-icon name="ticket" [size]="13" /> Partir d’un ticket</button>
              }
              <label class="so-label" for="so-title">Titre</label>
              <input
                id="so-title"
                type="text"
                class="so-input"
                maxlength="120"
                placeholder="Ex. : Connexion Google"
                [value]="missionTitle()"
                (input)="missionTitle.set($any($event.target).value)"
                [disabled]="busy()"
              />
              <label class="so-label" for="so-mission">Que doit faire l’équipe ?</label>
              <textarea
                id="so-mission"
                [rows]="fromTicket() ? 9 : 3"
                placeholder="Ex. : ajouter la connexion Google côté front et back"
                [value]="missionText()"
                (input)="missionText.set($any($event.target).value)"
                (paste)="onPaste($event)"
                [disabled]="busy()"
              ></textarea>

              <!-- Files the team should look at: screenshots, specs, logs. -->
              <div class="so-files">
                @for (f of files(); track f.key) {
                  <div class="so-file" [class.err]="f.state === 'err'" [title]="f.error ?? f.name">
                    @if (f.preview) {
                      <img class="so-file-thumb" [src]="f.preview" alt="" />
                    } @else {
                      <span class="so-file-thumb so-file-ext">{{ ext(f.name) }}</span>
                    }
                    <span class="so-file-text">
                      <span class="so-file-name">{{ f.name }}</span>
                      <span class="so-file-size">
                        @if (f.state === 'uploading') { <span class="tk-spin"></span> envoi… }
                        @else if (f.state === 'err') { {{ f.error }} }
                        @else { {{ size(f.size) }} }
                      </span>
                    </span>
                    <button type="button" class="so-file-x" title="Retirer" (click)="removeFile(f.key)">✕</button>
                  </div>
                }
                <label class="so-attach">
                  <input type="file" multiple hidden (change)="onPick($event)" [disabled]="busy()" />
                  <app-icon name="plus" [size]="12" /> Joindre des fichiers
                  <span>images, PDF, logs… · glisser-déposer ou coller une capture</span>
                </label>
              </div>

              <span class="so-label">Projets concernés</span>
              <div class="so-toggles">
                @for (p of society().projects; track p.id) {
                  <button
                    type="button"
                    class="so-toggle"
                    [class.on]="chosenProjects().has(p.id)"
                    [attr.aria-pressed]="chosenProjects().has(p.id)"
                    (click)="toggleProject(p.id)"
                  >
                    <span class="so-check">{{ chosenProjects().has(p.id) ? '✓' : '' }}</span>{{ p.name }}
                  </button>
                }
              </div>

              <!-- The branch: a new one, or one that already exists (a ticket's, a colleague's). -->
              <span class="so-label">Branche</span>
              @if (branchMode() === 'new' && ticketBranch(); as tb) {
                <div class="so-branch-hint">
                  <app-icon name="branch" [size]="13" />
                  <span>Une branche existe déjà pour {{ fromTicket()?.key }} : <code>{{ tb.name }}</code></span>
                  <button type="button" class="so-link" (click)="useBranch(tb.name)">Utiliser</button>
                </div>
              }
              <div class="so-seg" role="radiogroup" aria-label="Branche de la mission">
                <button type="button" role="radio" [class.on]="branchMode() === 'new'" [attr.aria-checked]="branchMode() === 'new'" (click)="branchMode.set('new')">
                  Nouvelle branche
                </button>
                <button type="button" role="radio" [class.on]="branchMode() === 'existing'" [attr.aria-checked]="branchMode() === 'existing'" (click)="branchMode.set('existing')">
                  Branche existante
                </button>
              </div>
              @if (branchMode() === 'new') {
                <div class="so-newbranch">
                  <app-icon name="branch" [size]="13" />
                  <input
                    type="text"
                    class="so-input so-mono"
                    placeholder="nom de la branche (vide : nommée par le village)"
                    [value]="newBranch()"
                    (input)="newBranch.set($any($event.target).value)"
                    (keydown.enter)="$event.preventDefault()"
                  />
                  <button type="button" class="so-link" title="Proposer un nom qui suit les procédures (noms de branches)" [disabled]="proposingBranch() || !missionText().trim()" (click)="proposeBranch()">
                    @if (proposingBranch()) { <span class="tk-spin"></span> } @else { Proposer }
                  </button>
                </div>
                @if (branchNote()) { <p class="so-hint">{{ branchNote() }}</p> }
              }
              @if (branchMode() === 'existing') {
                @if (!chosenProjects().size) {
                  <p class="so-hint">Coche d’abord les projets : on cherche la branche dans leurs dépôts.</p>
                } @else if (chosenBranch(); as b) {
                  <div class="so-ticket">
                    <app-icon name="branch" [size]="13" />
                    <span class="so-ticket-title so-mono">{{ b }}</span>
                    <button type="button" class="so-ticket-x" title="Choisir une autre branche" (click)="chosenBranch.set('')">✕</button>
                  </div>
                  @if (missingIn(b).length) {
                    <p class="so-hint">Absente de {{ missingIn(b).join(', ') }} : elle y sera créée depuis la branche de base.</p>
                  }
                } @else {
                  <div class="tp-tools">
                    <label class="tk-search">
                      <app-icon name="search" [size]="13" />
                      <input type="search" placeholder="Chercher une branche… (n° de ticket, nom)" [value]="branchQuery()"
                        (input)="branchQuery.set($any($event.target).value)" (keydown.enter)="$event.preventDefault()" />
                    </label>
                    <button type="button" class="tp-refresh" title="Récupérer les branches distantes (git fetch)" [disabled]="branchesBusy()" (click)="loadBranches(true)">
                      <app-icon name="refresh" [size]="13" [class.tk-turning]="branchesBusy()" />
                    </button>
                  </div>
                  <div class="so-branches">
                    @for (b of shownBranches(); track b.name) {
                      <button type="button" class="so-branch" [disabled]="b.inUse.length > 0" (click)="useBranch(b.name)"
                        [title]="b.inUse.length ? 'Déjà ouverte : ' + b.inUse[0].path : b.subject">
                        <span class="so-branch-name">{{ b.name }}</span>
                        <span class="so-branch-meta">
                          @if (b.inUse.length) { <span class="so-branch-busy">déjà ouverte</span> }
                          @for (p of b.projects; track p.id) {
                            <span class="so-branch-proj" [title]="p.local ? 'locale' : 'sur ' + p.remote">{{ p.name }}{{ p.local ? '' : ' ☁' }}</span>
                          }
                          <span class="so-branch-when">{{ when(b.date) }}</span>
                        </span>
                      </button>
                    } @empty {
                      <p class="tp-note">
                        @if (branchesBusy()) { <span class="tk-spin"></span> Lecture des branches… }
                        @else if (branchQuery()) { Aucune branche ne correspond. Essaie ↻ pour récupérer celles du remote. }
                        @else { Aucune branche à part la branche de base. }
                      </p>
                    }
                  </div>
                  @if (branchErrors().length) { <p class="so-hint so-err">{{ branchErrors().join(' · ') }}</p> }
                }
              }

              @if (assignedAgents().length || assignedSkills().length) {
                <details class="so-more">
                  <summary>Outils du manager ({{ chosen().size + chosenSkills().size }})</summary>
                  @for (name of assignedAgents(); track name) {
                    <label class="so-line">
                      <input type="checkbox" [checked]="chosen().has(name)" (change)="toggleChosen(name)" />
                      <span>{{ name }}</span><span class="so-tag">sous-agent</span>
                    </label>
                  }
                  @for (name of assignedSkills(); track name) {
                    <label class="so-line">
                      <input type="checkbox" [checked]="chosenSkills().has(name)" (change)="toggleChosenSkill(name)" />
                      <span>{{ name }}</span><span class="so-tag">skill</span>
                    </label>
                  }
                </details>
              }

              <p class="so-hint">Un manager coordonne, puis embauche un dev par projet coché.</p>
              <div class="so-actions">
                <button type="button" class="so-btn ghost" (click)="cancelCompose()">Annuler</button>
                <button
                  type="submit"
                  class="so-btn primary"
                  [disabled]="busy() || uploading() || !missionText().trim() || !chosenProjects().size || (branchMode() === 'existing' && !chosenBranch())"
                >
                  {{ busy() ? 'Préparation…' : uploading() ? 'Envoi des fichiers…' : 'Lancer la mission' }}
                </button>
              </div>
            </form>
          }

          @for (m of society().missions; track m.id) {
            <article class="so-card so-mission" [class.is-done]="missionDone(m)">
              @if (missionDone(m)) {
                <span class="mission-done-badge" title="Tout le monde a fini : à toi de relire et de livrer">✓ Fini · à toi</span>
              }
              @if (renamingMission() === m.id) {
                <input
                  #missionName
                  type="text"
                  class="so-input so-mission-rename"
                  maxlength="120"
                  [value]="nameOf(m)"
                  (keydown.enter)="renameMission(m, missionName.value)"
                  (keydown.escape)="renamingMission.set(null)"
                  (blur)="renameMission(m, missionName.value)"
                  autofocus
                />
              } @else {
                <h3 [title]="'Cliquer pour renommer\n\n' + m.text" (click)="renamingMission.set(m.id)">{{ nameOf(m) }}</h3>
              }
              <p class="so-meta">
                <span class="so-mono">{{ m.branch }}</span>
                <app-open-folder class="so-mission-open" [missionId]="m.id" [path]="m.dir" />
                @if (ticketUrl(m); as url) {
                  <a class="so-ticket-open small" [href]="url" target="_blank" rel="noopener" title="Ouvrir le ticket de cette mission">
                    <app-icon name="ticket" [size]="12" /> Ticket
                  </a>
                }
              </p>

              <ul class="so-team">
                @for (mem of membersOf(m); track mem.id) {
                  <li>
                    <button type="button" class="so-member" [class.blocked]="!!mem.blocker" (click)="memberClick.emit(mem)">
                      <span class="so-dot" [attr.data-state]="mem.blocker ? 'blocked' : mem.state"></span>
                      <span class="so-who">
                        @if (mem.role === 'dev') { Dev <b>{{ mem.folder ?? mem.projectName }}</b> } @else { <b>Manager</b> }
                      </span>
                      <span class="so-state">{{ mem.blocker ? 'bloqué' : stateLabel(mem.state) }}</span>
                      <span class="so-go">›</span>
                    </button>
                  </li>
                }
                @if (!membersOf(m).length) { <li class="so-hint">Plus personne sur cette mission.</li> }
              </ul>

              @if (m.legacy) {
                <p class="so-hint">Ancienne mission : son manager code lui-même.</p>
              } @else if (devCandidates(m).length) {
                @if (devFormFor() === m.id) {
                  <form class="so-devform" (submit)="hireDev(m, $event)">
                    <select name="project">
                      @for (p of devCandidates(m); track p.id) {
                        <option [value]="p.id">{{ p.name }}{{ inMission(m, p.id) ? '' : ' (nouveau)' }}</option>
                      }
                    </select>
                    <input name="task" type="text" autocomplete="off" placeholder="Tâche (facultatif)" />
                    <div class="so-actions">
                      <button type="button" class="so-btn ghost" (click)="devFormFor.set(null)">Annuler</button>
                      <button type="submit" class="so-btn primary">Ajouter</button>
                    </div>
                  </form>
                } @else {
                  <button type="button" class="so-link" (click)="devFormFor.set(m.id)">＋ Ajouter un dev</button>
                }
              }
            </article>
          } @empty {
            <p class="so-hint center">Aucune mission en cours.</p>
          }

          <!-- Finished missions: what was done, their PRs, and a way to pick one up again. -->
          @if (history().length) {
            <button type="button" class="so-hist-toggle" (click)="historyOpen.set(!historyOpen())" [attr.aria-expanded]="historyOpen()">
              <span class="dm-caret">{{ historyOpen() ? '▾' : '▸' }}</span> Historique · {{ history().length }}
            </button>
            @if (historyOpen()) {
              @for (h of history(); track h.id) {
                <article class="so-card so-hist">
                  <h3 [title]="h.text">{{ h.title }}</h3>
                  <p class="so-meta">
                    <span class="so-mono">{{ h.branch }}</span>
                    <span>· fermée {{ when(h.closedAt) }}</span>
                  </p>
                  @if (h.prs.length) {
                    <div class="so-hist-prs">
                      @for (pr of h.prs; track pr.url) {
                        <a class="so-pr" [attr.data-state]="pr.state" [href]="pr.url" target="_blank" rel="noopener" [title]="pr.title">
                          {{ pr.project }} #{{ pr.number }} · {{ prState(pr.state) }}
                        </a>
                      }
                    </div>
                  } @else {
                    <p class="so-hint">Aucune PR ouverte.</p>
                  }
                  @if (historyDetails() === h.id) {
                    <div class="so-hist-reports">
                      @for (mem of h.members; track mem.label) {
                        @if (mem.report) {
                          <p class="so-hist-who">{{ mem.label }}</p>
                          <p class="so-hist-report">{{ mem.report }}</p>
                        }
                      }
                    </div>
                  }
                  <div class="so-hist-actions">
                    <button type="button" class="so-btn primary small" (click)="relaunch(h)" title="Nouvelle mission sur la même branche, avec ce qui a déjà été fait">↻ Relancer</button>
                    <button type="button" class="so-link" (click)="historyDetails.set(historyDetails() === h.id ? null : h.id)">
                      {{ historyDetails() === h.id ? 'Masquer' : 'Ce qui a été fait' }}
                    </button>
                    <button type="button" class="so-link" [disabled]="refreshingHistory() === h.id" (click)="refreshHistory(h)" title="Relire l’état des PR sur GitHub">
                      @if (refreshingHistory() === h.id) { <span class="tk-spin"></span> lecture… } @else { État des PR }
                    </button>
                    @if (historyNote()?.id === h.id) { <span class="so-hist-note">{{ historyNote()!.text }}</span> }
                    <button type="button" class="so-link danger" (click)="forgetHistory(h)">Supprimer</button>
                  </div>
                </article>
              }
            }
          }
        }
      }

      <!-- ===================================================== projects -->
      @if (tab() === 'projects') {
        @for (p of society().projects; track p.id) {
          <article class="so-card so-project">
            <div class="so-row">
              <h3>{{ p.name }}</h3>
              <span class="so-pill">{{ p.defaultBranch }}</span>
              <button type="button" class="so-icon" title="Plus d’actions" (click)="toggleMenu(p.id)">⋯</button>
            </div>
            <p class="so-meta so-mono" [title]="p.repoPath">{{ shortPath(p.repoPath) }}</p>

            @if (p.agents.length || p.skills.length) {
              <div class="so-chips">
                @for (n of p.agents; track n) { <span class="so-chip">{{ n }}</span> }
                @for (n of p.skills; track n) { <span class="so-chip skill">{{ n }}</span> }
              </div>
            }

            <div class="so-tools">
              <app-preview [projectId]="p.id" />
              <app-open-folder [projectId]="p.id" [path]="p.repoPath" />
              <button type="button" class="so-btn small" (click)="openSettings(p.id)">
                Procédures et outils
                @if (p.rules.trim() || p.procedures?.length) { <span class="so-mark" title="Ce projet a des procédures">●</span> }
              </button>
            </div>

            @if (menuFor() === p.id) {
              <div class="so-menu">
                @if (otherSocieties().length) {
                  <label class="so-line">
                    Déplacer vers
                    <select (change)="move(p, $event)">
                      <option value="">choisir…</option>
                      @for (o of otherSocieties(); track o.id) { <option [value]="o.id">{{ o.name }}</option> }
                    </select>
                  </label>
                }
                <button type="button" class="so-btn danger small" (click)="removeProject(p)">Retirer du village</button>
              </div>
            }
          </article>
        } @empty {
          <p class="so-hint center">Aucun projet. Chaque projet devient un bâtiment du quartier.</p>
        }

        <section class="so-card so-add">
          <h3>Ajouter un projet</h3>
          <button type="button" class="so-btn primary block" [disabled]="adding()" (click)="pick(addInput)">
            {{ adding() ? 'Ajout…' : 'Choisir un dossier…' }}
          </button>
          <form (submit)="addProject($event)">
            <input
              #addInput
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="ou colle un chemin / une URL git"
              [disabled]="adding()"
            />
            <button type="submit" class="so-btn" [disabled]="adding()">Ajouter</button>
          </form>
        </section>
      }

      <!-- ===================================================== settings -->
      @if (tab() === 'settings') {
        <section class="so-card so-target">
          <label class="so-label" for="so-target">Réglages pour</label>
          <select id="so-target" class="so-select" (change)="editFor($any($event.target).value)">
            <option value="society" [selected]="target() === 'society'">toute la société</option>
            @for (p of society().projects; track p.id) {
              <option [value]="p.id" [selected]="target() === p.id">le projet {{ p.name }}</option>
            }
          </select>
        </section>

        <section class="so-card">
          <div class="so-row">
            <h3>Procédures</h3>
            <button type="button" class="so-btn small" (click)="openProcedures.emit('new')"><app-icon name="plus" [size]="12" /> Nouvelle</button>
          </div>
          <p class="so-hint">
            @if (target() === 'society') {
              Suivies par <b>tous les agents</b> de la société : le manager et chaque dev.
            } @else {
              Suivies par les <b>devs de {{ targetName() }}</b>, en plus de celles de la société. Le manager les reçoit aussi pour vérifier leur travail.
            }
          </p>

          @if (target() !== 'society' && inheritedProcedures().length) {
            <p class="so-hint so-inherit">Déjà suivies via la société : {{ inheritedProcedures().join(', ') }}</p>
          }

          <div class="so-procs">
            @for (p of procedureLib(); track p.id) {
              <label class="so-proc" [class.on]="procDraft().has(p.id!)">
                <input type="checkbox" [checked]="procDraft().has(p.id!)" (change)="toggleProc(p.id!)" />
                <span class="so-proc-body">
                  <span class="so-proc-name">{{ p.name }}</span>
                  @if (p.description) { <span class="so-proc-desc">{{ p.description }}</span> }
                </span>
                <button type="button" class="so-proc-open" title="Ouvrir dans l’éditeur" (click)="$event.preventDefault(); openProcedures.emit(p.id!)">
                  <app-icon name="external" [size]="12" />
                </button>
              </label>
            } @empty {
              <div class="so-proc-empty">
                <p>Aucune procédure dans la bibliothèque.</p>
                <button type="button" class="so-btn primary small" (click)="openProcedures.emit('new')">Écrire la première</button>
              </div>
            }
          </div>

          <details class="so-extra" [open]="rulesDraft().trim().length > 0">
            <summary>Règles en plus, propres à {{ target() === 'society' ? 'la société' : targetName() }}</summary>
            <textarea
              class="so-rules"
              rows="5"
              spellcheck="false"
              [placeholder]="rulesPlaceholder"
              [value]="rulesDraft()"
              (input)="rulesDraft.set($any($event.target).value)"
            ></textarea>
            <div class="so-rules-bar">
              <button type="button" class="so-btn small" (click)="mdInput.click()">Importer un .md…</button>
              <input
                #mdInput
                type="file"
                accept=".md,.markdown,.txt,text/markdown,text/plain"
                multiple
                hidden
                (change)="importRules(mdInput)"
              />
              @if (rulesDraft().trim()) {
                <button type="button" class="so-btn small" title="En faire une procédure de la bibliothèque, réutilisable ailleurs" (click)="moveToLibrary()">
                  Transformer en procédure
                </button>
              }
              <span class="so-meta" [class.over]="rulesDraft().length > rulesMax">
                {{ rulesDraft().length.toLocaleString('fr-FR') }} / {{ rulesMax.toLocaleString('fr-FR') }}
              </span>
            </div>
          </details>

          <p class="so-hint">
            Rien n’est enregistré avant le bouton ci-dessous. Un agent déjà au travail ne voit les changements qu’après avoir été réveillé.
          </p>
          <div class="so-actions">
            <button
              type="button"
              class="so-btn primary"
              [disabled]="savingRules() || !(rulesChanged() || procChanged()) || rulesDraft().length > rulesMax"
              (click)="saveRules()"
            >
              {{ savingRules() ? 'Enregistrement…' : 'Enregistrer les procédures' }}
            </button>
          </div>
        </section>

        <section class="so-card">
          <h3>Sous-agents et skills</h3>
          <p class="so-hint">
            Installés chez {{ target() === 'society' ? 'les managers de la société' : 'les devs de ' + targetName() }}.
          </p>

          <span class="so-label">Sous-agents</span>
          @for (t of library(); track t.name) {
            <label class="so-line">
              <input type="checkbox" [checked]="draft().has(t.name)" (change)="toggleDraft(t.name)" />
              <span class="so-swatch" [style.background]="dot(t.color)"></span>
              <span class="so-ellipsis">{{ t.name }}</span>
            </label>
          } @empty {
            <p class="so-hint">Bibliothèque vide : crée des modèles dans « Sous-agents ».</p>
          }

          <span class="so-label">Skills</span>
          @for (sk of skillLibrary(); track sk.name) {
            <label class="so-line">
              <input type="checkbox" [checked]="draftSkills().has(sk.name)" (change)="toggleDraftSkill(sk.name)" />
              <span class="so-ellipsis" [title]="sk.description">{{ sk.name }}</span>
            </label>
          } @empty {
            <p class="so-hint">Aucun skill : crées-en dans « Skills ».</p>
          }

          <div class="so-actions">
            <button type="button" class="so-btn primary" [disabled]="saving()" (click)="saveSelection()">
              {{ saving() ? 'Enregistrement…' : 'Enregistrer' }}
            </button>
          </div>
        </section>

        <section class="so-card so-danger">
          <h3>Zone sensible</h3>
          <p class="so-hint">Les dépôts restent sur le disque. Refusé tant qu’une mission est en cours.</p>
          <button type="button" class="so-btn danger" (click)="remove.emit()">Retirer la société du village</button>
        </section>
      }
    </div>

    @if (msg()) {
      <div class="so-toast" [class]="msgKind()" (click)="msg.set('')">{{ msg() }}</div>
    }
  `,
})
export class SocietyPanelComponent {
  /** Null means the stylesheet's default width. Remembered between visits. */
  readonly width = signal<number | null>(readPanelWidth());

  startResize(ev: PointerEvent): void {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = (ev.currentTarget as HTMLElement).parentElement?.getBoundingClientRect().width ?? 400;
    // Pinned to the right: dragging left makes it wider.
    const move = (e: PointerEvent) => this.width.set(clampPanelWidth(startW + startX - e.clientX));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('sp-resizing');
      const w = this.width();
      if (w !== null) localStorage.setItem(PANEL_WIDTH_KEY, String(w));
    };
    document.body.classList.add('sp-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  resetWidth(): void {
    this.width.set(null);
    localStorage.removeItem(PANEL_WIDTH_KEY);
  }

  readonly society = input.required<Society>();
  /** Every society, for moving a project from one to another. */
  readonly societies = input<Society[]>([]);

  readonly close = output<void>();
  readonly remove = output<void>();
  readonly hire = output<{ mission: string; title: string; branch: string; attachments: string[]; projectIds: string[]; agents: string[]; skills: string[] }>();
  readonly memberClick = output<Manager>();
  /** The way to connect a tracker: the Tickets view. */
  readonly openTickets = output<void>();
  /** The procedure library, on one procedure (its id) or a new one ('new'). */
  readonly openProcedures = output<string>();

  private readonly village = inject(VillageService);
  private readonly tickets = inject(TicketsService);

  /** The ticket the mission being composed starts from. */
  readonly fromTicket = signal<Ticket | null>(null);
  readonly pickingTicket = signal(false);
  /** Reading a ticket's description, when the map's board sent one here. */
  readonly briefing = signal(false);
  readonly takenTickets = computed(() => this.tickets.inMission(this.society()));

  readonly busy = signal(false);
  readonly adding = signal(false);
  readonly saving = signal(false);
  readonly target = signal<SelectionTarget>('society');
  readonly msg = signal('');
  readonly msgKind = signal<'ok' | 'err' | ''>('');

  readonly tabs = [
    { id: 'missions', label: 'Missions' },
    { id: 'projects', label: 'Projets' },
    { id: 'settings', label: 'Réglages' },
  ] as const;
  readonly tab = signal<'missions' | 'projects' | 'settings'>('missions');
  readonly composing = signal(false);
  readonly missionText = signal('');
  /** The mission's short name: the team's name on the map. */
  readonly missionTitle = signal('');
  /** Files attached to the mission being composed, uploaded as soon as chosen. */
  readonly files = signal<AttachedFile[]>([]);
  readonly uploading = computed(() => this.files().some((f) => f.state === 'uploading'));
  readonly dropping = signal(false);

  /** A new branch, or one that already exists in the projects' repositories. */
  readonly branchMode = signal<'new' | 'existing'>('new');
  readonly chosenBranch = signal('');
  /** The new branch's name, proposed from the procedures and editable. Empty: the village names it. */
  readonly newBranch = signal('');
  readonly proposingBranch = signal(false);
  readonly branchNote = signal('');
  /** Bumped on every proposal, so a late answer never overwrites a newer one. */
  private branchAsk = 0;
  readonly branchQuery = signal('');
  readonly branches = signal<BranchOption[]>([]);
  readonly branchesBusy = signal(false);
  readonly branchErrors = signal<string[]>([]);
  /** Which projects the list was read for: re-read when the choice changes. */
  private branchesFor = '';

  readonly shownBranches = computed(() => {
    const words = this.branchQuery().toLowerCase().split(/\s+/).filter(Boolean);
    return this.branches()
      .filter((b) => words.every((w) => b.name.toLowerCase().includes(w)))
      .slice(0, 60);
  });

  /** The branch an existing ticket already has, found by its number. */
  readonly ticketBranch = computed(() => {
    const t = this.fromTicket();
    if (!t) return null;
    const ref = ticketRef(t.key);
    return this.branches().find((b) => !b.inUse.length && ref.test(b.name)) ?? null;
  });

  // ----------------------------------------------------------- history
  /** This society's finished missions, the most recent first. */
  readonly history = signal<HistoryEntry[]>([]);
  readonly historyOpen = signal(false);
  readonly historyDetails = signal<string | null>(null);
  /** Missions seen open last time: one that disappears was just closed. */
  private missionIds = '';

  async loadHistory(): Promise<void> {
    const r = await this.village.send<Reply & { history?: HistoryEntry[] }>({ type: 'history:list', societyId: this.society().id });
    if (r.ok) this.history.set(r.history ?? []);
  }

  prState(state: string): string {
    return ({ OPEN: 'ouverte', MERGED: 'fusionnée', CLOSED: 'fermée' } as Record<string, string>)[state] ?? state.toLowerCase();
  }

  /** Which entry's PRs are being read, and what the last read said. */
  readonly refreshingHistory = signal<string | null>(null);
  readonly historyNote = signal<{ id: string; text: string } | null>(null);

  async refreshHistory(h: HistoryEntry): Promise<void> {
    this.refreshingHistory.set(h.id);
    this.historyNote.set(null);
    const r = await this.village.send<Reply & { entry?: HistoryEntry }>({ type: 'history:refresh', id: h.id });
    this.refreshingHistory.set(null);
    if (!r.ok || !r.entry) {
      this.historyNote.set({ id: h.id, text: r.error ?? 'lecture des PR impossible' });
      return;
    }
    // Say what the read found: an unchanged list looks exactly like a dead button.
    const before = new Map(h.prs.map((p) => [p.url, p.state]));
    const changed = r.entry.prs.filter((p) => before.get(p.url) !== p.state).length;
    this.history.update((list) => list.map((x) => (x.id === h.id ? r.entry! : x)));
    this.historyNote.set({
      id: h.id,
      text: changed ? `✓ ${changed} PR mise${changed > 1 ? 's' : ''} à jour` : '✓ à jour, rien n’a changé',
    });
    setTimeout(() => {
      if (this.historyNote()?.id === h.id) this.historyNote.set(null);
    }, 4000);
  }

  async forgetHistory(h: HistoryEntry): Promise<void> {
    if (!confirm(`Supprimer « ${h.title} » de l’historique ?\n\nLa branche et les PR ne sont pas touchées.`)) return;
    const r = await this.village.send<Reply>({ type: 'history:remove', id: h.id });
    if (!r.ok) {
      this.say(r.error ?? 'suppression impossible', 'err');
      return;
    }
    this.history.update((list) => list.filter((x) => x.id !== h.id));
  }

  /**
   * Pick a finished mission up: the form, filled with the same branch and
   * projects and a brief that says what was done. The user reads, then launches.
   */
  async relaunch(h: HistoryEntry): Promise<void> {
    const r = await this.village.send<Reply & { title?: string; text?: string; branch?: string; projectIds?: string[] }>({ type: 'history:relaunch', id: h.id });
    if (!r.ok) {
      this.say(r.error ?? 'relance impossible', 'err');
      return;
    }
    this.cancelCompose();
    this.tab.set('missions');
    this.composing.set(true);
    this.missionTitle.set(r.title ?? h.title);
    this.missionText.set(r.text ?? '');
    this.chosenProjects.set(new Set(r.projectIds ?? []));
    this.branchMode.set('existing');
    this.chosenBranch.set(r.branch ?? h.branch);
    this.say('mission préparée : relis le texte, puis lance', 'ok');
  }

  /** The mission whose title is being edited. */
  readonly renamingMission = signal<string | null>(null);
  readonly renaming = signal(false);
  /** The mission whose "add a dev" form is open. */
  readonly devFormFor = signal<string | null>(null);
  /** The project whose extra actions (move, remove) are shown. */
  readonly menuFor = signal<string | null>(null);

  readonly library = signal<AgentTemplate[]>([]);
  readonly skillLibrary = signal<SkillTemplate[]>([]);
  readonly chosen = signal<Set<string>>(new Set());
  readonly chosenSkills = signal<Set<string>>(new Set());
  readonly draft = signal<Set<string>>(new Set());
  readonly draftSkills = signal<Set<string>>(new Set());
  /** No project is pre-checked: which repositories a mission spans is a choice. */
  readonly chosenProjects = signal<Set<string>>(new Set());

  /** The procedures being edited, for the current target. */
  readonly rulesDraft = signal('');
  readonly savingRules = signal(false);
  /** The daemon's cap: the procedures go into every agent's system prompt. */
  readonly rulesMax = 100_000;
  readonly rulesPlaceholder =
    'Ex. :\n- Écrire les tests avant de corriger un bug.\n- Lancer le lint et les tests avant de rendre la main.\n- Messages de commit en français, au format conventionnel.';

  /** What is saved for the current target, to tell whether the draft changed. */
  readonly savedRules = computed(() => {
    const t = this.target();
    if (t === 'society') return this.society().rules ?? '';
    return this.society().projects.find((p) => p.id === t)?.rules ?? '';
  });
  readonly rulesChanged = computed(() => this.rulesDraft() !== this.savedRules());

  private readonly proceduresSvc = inject(ProceduresService);
  readonly procedureLib = this.proceduresSvc.list;
  /** Library procedures chosen for the current target, being edited. */
  readonly procDraft = signal<Set<string>>(new Set());
  readonly savedProcs = computed(() => {
    const t = this.target();
    const ids = t === 'society' ? this.society().procedures : this.society().projects.find((p) => p.id === t)?.procedures;
    return new Set(ids ?? []);
  });
  readonly procChanged = computed(() => {
    const a = this.procDraft();
    const b = this.savedProcs();
    return a.size !== b.size || [...a].some((x) => !b.has(x));
  });
  /** A project's devs already follow the society's: said, not offered twice. */
  readonly inheritedProcedures = computed(() => {
    const ids = new Set(this.society().procedures ?? []);
    return this.procedureLib()
      .filter((p) => p.id && ids.has(p.id))
      .map((p) => p.name);
  });
  readonly targetName = computed(() => this.society().projects.find((p) => p.id === this.target())?.name ?? '');

  readonly assignedAgents = computed(() => this.society().agents ?? []);
  readonly assignedSkills = computed(() => this.society().skills ?? []);
  readonly otherSocieties = computed(() => this.societies().filter((s) => s.id !== this.society().id));

  constructor() {
    void this.loadLibraries();
    // The history: read for this society, and again whenever a mission
    // closes — its record is written as it goes.
    effect(() => {
      const id = this.society().id;
      const open = this.society().missions.map((m) => m.id).sort().join(',');
      const closed = this.missionIds && this.missionIds.split(',').some((x) => x && !open.split(',').includes(x));
      const changedSociety = !this.missionIds.startsWith(`${id}:`);
      this.missionIds = `${id}:${open}`;
      if (changedSociety || closed) untracked(() => void this.loadHistory());
    });
    // The branch list follows the chosen projects, read when it is needed:
    // the existing-branch picker is open, or a ticket might have one.
    effect(() => {
      const wanted = this.composing() && (this.branchMode() === 'existing' || this.fromTicket() !== null);
      const key = [...this.chosenProjects()].sort().join(',');
      if (!wanted) return;
      untracked(() => {
        if (key !== this.branchesFor) void this.loadBranches();
      });
    });
    // A ticket sent from the map's board or the Tickets view: open the form on it.
    effect(() => {
      const p = this.tickets.pending();
      if (!p || p.societyId !== this.society().id) return;
      untracked(() => {
        this.tickets.pending.set(null);
        void this.composeFrom(p.ticket, p.brief);
      });
    });
  }

  private async composeFrom(t: Ticket, ready?: string): Promise<void> {
    this.tab.set('missions');
    this.composing.set(true);
    this.pickingTicket.set(false);
    this.fromTicket.set(null);
    this.briefing.set(true);
    const brief = ready ?? (await this.tickets.brief(t));
    this.briefing.set(false);
    this.useTicket(t, brief);
  }

  useTicket(t: Ticket, brief: string): void {
    this.fromTicket.set(t);
    this.pickingTicket.set(false);
    this.missionText.set(brief);
    this.missionTitle.set(titleFromTicket(t));
    // Branches are usually named after their ticket: search by its number.
    this.branchQuery.set(t.key.replace(/^#/, ''));
    // A project named like the ticket's is most likely the one concerned.
    const match = this.society().projects.filter((p) => p.name.toLowerCase() === t.project.toLowerCase());
    if (match.length && !this.chosenProjects().size) this.chosenProjects.set(new Set(match.map((p) => p.id)));
    // The village creates the branch before any agent starts: the naming
    // procedure has to be applied here, not left to the agent.
    void this.proposeBranch();
  }

  /** Ask the daemon for a branch name that follows the procedures. */
  async proposeBranch(): Promise<void> {
    const text = this.missionText().trim();
    if (!text) return;
    const ask = ++this.branchAsk;
    const t = this.fromTicket();
    this.proposingBranch.set(true);
    this.branchNote.set('');
    const r = await this.village.send<Reply & { branch?: string; source?: string; warning?: string }>({
      type: 'mission:proposeBranch',
      societyId: this.society().id,
      projectIds: [...this.chosenProjects()],
      title: this.missionTitle().trim(),
      text,
      ticket: t ? { key: t.key, title: t.title, type: t.type } : null,
    });
    if (ask !== this.branchAsk) return;
    this.proposingBranch.set(false);
    if (!r.ok || !r.branch) {
      this.branchNote.set(r.error ?? 'proposition impossible : écris le nom toi-même');
      return;
    }
    this.newBranch.set(r.branch);
    this.branchNote.set(
      r.source === 'procedure'
        ? 'Proposé d’après tes procédures : modifie-le si besoin.'
        : r.warning
          ? `Pas de proposition (${r.warning}) : nom du village.`
          : 'Aucune procédure sur les branches : nom du village.',
    );
  }

  dropTicket(): void {
    this.fromTicket.set(null);
    this.missionText.set('');
    this.missionTitle.set('');
  }

  /** The ticket a mission started from: its brief carries the link (see `missionFromTicket`). */
  ticketUrl(m: Mission): string | null {
    const url = /^Ticket : (https?:\/\/\S+)$/m.exec(m.text)?.[1] ?? null;
    return url;
  }

  nameOf(m: Mission): string {
    return missionTitle(m);
  }

  async renameMission(m: Mission, value: string): Promise<void> {
    if (this.renamingMission() !== m.id) return;
    this.renamingMission.set(null);
    const title = value.replace(/\s+/g, ' ').trim();
    if (title === (m.title ?? '').trim() || (!title && !m.title)) return;
    const r = await this.village.send({ type: 'mission:rename', missionId: m.id, title });
    if (!r.ok) this.say(r.error ?? 'renommage impossible', 'err');
  }

  // --------------------------------------------------------- attachments

  onPick(e: Event): void {
    const input = e.target as HTMLInputElement;
    this.attach([...(input.files ?? [])]);
    input.value = '';
  }

  onDragOver(e: DragEvent): void {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    this.dropping.set(true);
  }

  onDrop(e: DragEvent): void {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    this.dropping.set(false);
    this.attach([...e.dataTransfer.files]);
  }

  /** A screenshot pasted into the brief becomes an attachment, not text. */
  onPaste(e: ClipboardEvent): void {
    const images = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!images.length) return;
    e.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    this.attach(images.map((f, i) => new File([f], `capture-${stamp}${i ? `-${i + 1}` : ''}.${f.type.split('/')[1] || 'png'}`, { type: f.type })));
  }

  private attach(list: File[]): void {
    const room = MAX_FILES - this.files().length;
    if (list.length > room) this.say(`${MAX_FILES} fichiers au plus par mission`, 'err');
    for (const file of list.slice(0, Math.max(0, room))) {
      const key = `${Date.now()}-${Math.random()}`;
      const entry: AttachedFile = {
        key,
        name: file.name,
        size: file.size,
        state: 'uploading',
        preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      };
      if (file.size > MAX_FILE_BYTES) {
        entry.state = 'err';
        entry.error = 'trop lourd (25 Mo max)';
        this.files.update((l) => [...l, entry]);
        continue;
      }
      this.files.update((l) => [...l, entry]);
      void this.village.upload(file).then((r) => {
        this.files.update((l) =>
          l.map((f) =>
            f.key !== key ? f : r.ok ? { ...f, id: r.id, name: r.name ?? f.name, state: 'ok' } : { ...f, state: 'err', error: r.error ?? 'envoi impossible' },
          ),
        );
        // Removed while it was uploading: drop what the daemon kept.
        if (r.ok && r.id && !this.files().some((f) => f.key === key)) void this.village.send({ type: 'attachment:discard', id: r.id });
      });
    }
  }

  removeFile(key: string): void {
    const f = this.files().find((x) => x.key === key);
    if (!f) return;
    if (f.preview) URL.revokeObjectURL(f.preview);
    if (f.id) void this.village.send({ type: 'attachment:discard', id: f.id });
    this.files.update((l) => l.filter((x) => x.key !== key));
  }

  /** `discard`: also tell the daemon to drop what it staged. */
  private clearFiles(discard: boolean): void {
    for (const f of this.files()) {
      if (f.preview) URL.revokeObjectURL(f.preview);
      if (discard && f.id) void this.village.send({ type: 'attachment:discard', id: f.id });
    }
    this.files.set([]);
  }

  ext(name: string): string {
    const e = name.includes('.') ? name.split('.').pop()! : '';
    return (e || 'fic').slice(0, 4).toUpperCase();
  }

  size(bytes: number): string {
    if (bytes < 1024) return `${bytes} o`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
    return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`;
  }

  // ------------------------------------------------------------ branches

  async loadBranches(fetch = false): Promise<void> {
    const ids = [...this.chosenProjects()];
    if (!ids.length) {
      this.branches.set([]);
      this.branchesFor = '';
      return;
    }
    const key = ids.sort().join(',');
    this.branchesFor = key;
    this.branchesBusy.set(true);
    const r = await this.village.send<BranchesReply>({ type: 'branches:list', projectIds: ids, fetch });
    // The projects changed while this was reading: a newer read is coming.
    if (this.branchesFor !== key) return;
    this.branchesBusy.set(false);
    this.branches.set(r.ok ? (r.branches ?? []) : []);
    this.branchErrors.set(r.ok ? (r.errors ?? []) : [r.error ?? 'lecture des branches impossible']);
  }

  useBranch(name: string): void {
    this.branchMode.set('existing');
    this.chosenBranch.set(name);
  }

  /** Projects of the mission that do not have this branch yet. */
  missingIn(name: string): string[] {
    const b = this.branches().find((x) => x.name === name);
    const have = new Set(b?.projects.map((p) => p.id) ?? []);
    return this.society()
      .projects.filter((p) => this.chosenProjects().has(p.id) && !have.has(p.id))
      .map((p) => p.name);
  }

  when(ms: number): string {
    return ms ? ago(new Date(ms).toISOString()) : '';
  }

  private resetBranch(): void {
    this.branchMode.set('new');
    this.chosenBranch.set('');
    this.branchQuery.set('');
    this.branchAsk++;
    this.newBranch.set('');
    this.branchNote.set('');
    this.proposingBranch.set(false);
  }

  cancelCompose(): void {
    this.resetBranch();
    this.clearFiles(true);
    this.composing.set(false);
    this.pickingTicket.set(false);
    this.fromTicket.set(null);
  }

  private async loadLibraries(): Promise<void> {
    const [agents, skills] = await Promise.all([
      this.village.send<AgentListReply>({ type: 'agent:list' }),
      this.village.send<SkillListReply>({ type: 'skill:list' }),
    ]);
    if (agents.ok) this.library.set(agents.agents ?? []);
    if (skills.ok) this.skillLibrary.set(skills.skills ?? []);
    void this.proceduresSvc.load();
    // The hire form defaults to everything the society assigns its managers.
    this.chosen.set(new Set(this.assignedAgents()));
    this.chosenSkills.set(new Set(this.assignedSkills()));
  }

  // ------------------------------------------------------------ missions

  membersOf(m: Mission): Manager[] {
    return this.society()
      .managers.filter((x) => x.missionId === m.id)
      .sort((a, b) => (a.role === b.role ? 0 : a.role === 'manager' ? -1 : 1));
  }

  inMission(m: Mission, projectId: string): boolean {
    return m.projects.some((p) => p.projectId === projectId);
  }

  /** Projects that can still get a dev in this mission: one dev per project. */
  devCandidates(m: Mission): Project[] {
    const taken = new Set(this.membersOf(m).filter((x) => x.role === 'dev').map((x) => x.projectId));
    return this.society().projects.filter((p) => !taken.has(p.id));
  }

  async hireDev(m: Mission, event: Event): Promise<void> {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const projectId = (form.elements.namedItem('project') as HTMLSelectElement | null)?.value ?? '';
    const taskInput = form.elements.namedItem('task') as HTMLInputElement | null;
    if (!projectId) return;
    const r = await this.village.send<HireReply>({
      type: 'dev:hire',
      missionId: m.id,
      projectId,
      task: taskInput?.value.trim() ?? '',
    });
    if (!r.ok) {
      this.say(r.error ?? 'embauche impossible', 'err');
      return;
    }
    if (taskInput) taskInput.value = '';
    this.devFormFor.set(null);
    this.say('dev embauché', 'ok');
  }

  // ------------------------------------------------------------ projects

  async addProject(event: Event): Promise<void> {
    event.preventDefault();
    const input = (event.target as HTMLFormElement).querySelector('input') as HTMLInputElement | null;
    const target = input?.value.trim() ?? '';
    if (!target) {
      this.say('choisis un dossier (Parcourir…) ou colle un chemin / une URL', 'err');
      return;
    }
    this.adding.set(true);
    this.say(target.includes('://') ? 'clonage en cours…' : 'lecture du dépôt…', '');
    const r = await this.village.send<AddSocietyReply>({ type: 'project:add', target, societyId: this.society().id });
    this.adding.set(false);
    if (!r.ok) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    if (input) input.value = '';
    this.say(r.initialised ? `dépôt git initialisé — ajouté : ${r.name}` : `ajouté : ${r.name}`, 'ok');
  }

  /** The browser cannot see absolute paths, so the daemon opens the system picker. */
  async pick(input: HTMLInputElement): Promise<void> {
    this.adding.set(true);
    const r = await this.village.send<PickFolderReply>({ type: 'project:pick' });
    this.adding.set(false);
    if (!r.ok) {
      this.say(r.error ?? 'sélecteur indisponible', 'err');
      return;
    }
    if (r.cancelled || !r.path) return;
    input.value = r.path;
    input.form?.requestSubmit();
  }

  async removeProject(p: Project): Promise<void> {
    if (!confirm(`Retirer « ${p.name} » du village ?\n\nLe dépôt reste sur le disque.`)) return;
    const r = await this.village.send<Reply>({ type: 'project:remove', id: p.id });
    this.say(r.ok ? `${p.name} retiré` : (r.error ?? 'échec'), r.ok ? 'ok' : 'err');
  }

  async move(p: Project, event: Event): Promise<void> {
    const select = event.target as HTMLSelectElement;
    const societyId = select.value;
    select.value = '';
    if (!societyId) return;
    const r = await this.village.send<Reply>({ type: 'project:move', id: p.id, societyId });
    this.say(r.ok ? `${p.name} déplacé` : (r.error ?? 'échec'), r.ok ? 'ok' : 'err');
  }

  async saveName(value: string): Promise<void> {
    if (!this.renaming()) return;
    this.renaming.set(false);
    const name = value.trim();
    if (!name || name === this.society().name) return;
    const r = await this.village.send<Reply>({ type: 'society:rename', id: this.society().id, name });
    if (!r.ok) this.say(r.error ?? 'échec', 'err');
  }

  toggleMenu(id: string): void {
    this.menuFor.set(this.menuFor() === id ? null : id);
  }

  /** Every member of the mission has finished, nobody is blocked: the user's turn. */
  missionDone(m: Mission): boolean {
    return this.membersOf(m).some((mem) => mem.missionDone && !mem.blocker);
  }

  stateLabel(state: string): string {
    return STATE_LABEL[state] ?? state;
  }

  /** The home directory as `~`: the full path is in the tooltip. */
  shortPath(p: string): string {
    return p.replace(/^\/(Users|home)\/[^/]+/, '~').replace(/^[A-Z]:\\Users\\[^\\]+/i, '~');
  }

  plural(n: number, word: string): string {
    return `${n} ${word}${n > 1 ? 's' : ''}`;
  }

  // ---------------------------------------------------------- selections

  /** Open the editor on a target: the society's managers, or one project's devs. */
  editFor(target: SelectionTarget): void {
    this.target.set(target);
    const p = this.society().projects.find((x) => x.id === target);
    this.draft.set(new Set(p ? p.agents : this.assignedAgents()));
    this.draftSkills.set(new Set(p ? p.skills : this.assignedSkills()));
    this.rulesDraft.set(p ? p.rules : (this.society().rules ?? ''));
    this.procDraft.set(new Set(p ? (p.procedures ?? []) : (this.society().procedures ?? [])));
  }

  toggleProc(id: string): void {
    const next = new Set(this.procDraft());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.procDraft.set(next);
  }

  /**
   * The free text becomes a library procedure, chosen here in its place:
   * written once, it can then be given to other societies and projects.
   */
  async moveToLibrary(): Promise<void> {
    const body = this.rulesDraft().trim();
    if (!body) return;
    const owner = this.target() === 'society' ? this.society().name : this.targetName();
    const taken = new Set(this.procedureLib().map((p) => p.name.toLowerCase()));
    let name = `Règles ${owner}`;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `Règles ${owner} ${i}`;
    const r = await this.proceduresSvc.save({ name, description: '', body });
    if (!r.ok || !r.procedure?.id) {
      this.say(r.error ?? 'échec', 'err');
      return;
    }
    this.procDraft.set(new Set([...this.procDraft(), r.procedure.id]));
    this.rulesDraft.set('');
    await this.saveRules();
    this.say(`procédure « ${name} » créée : renomme-la dans la bibliothèque`, 'ok');
  }

  /** Switching tabs reloads the settings drafts from what is saved. */
  openTab(id: 'missions' | 'projects' | 'settings'): void {
    if (id === 'settings' && this.tab() !== 'settings') this.editFor(this.target());
    this.tab.set(id);
  }

  openSettings(projectId: string): void {
    this.editFor(projectId);
    this.tab.set('settings');
  }

  /**
   * Read .md files in the browser and append them to the draft, each under a
   * heading named after it — several documents stay told apart once merged.
   */
  async importRules(input: HTMLInputElement): Promise<void> {
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    const parts: string[] = [];
    for (const f of files) {
      if (f.size > this.rulesMax * 4) {
        this.say(`${f.name} est trop gros`, 'err');
        return;
      }
      const text = (await f.text()).replace(/\r\n/g, '\n').trim();
      if (text) parts.push(`## ${f.name.replace(/\.(md|markdown|txt)$/i, '')}\n\n${text}`);
    }
    if (!parts.length) {
      this.say('fichier vide', 'err');
      return;
    }
    const current = this.rulesDraft().trimEnd();
    this.rulesDraft.set([current, ...parts].filter(Boolean).join('\n\n'));
    this.say(
      `${this.plural(parts.length, 'fichier')} importé${parts.length > 1 ? 's' : ''} : pense à enregistrer`,
      this.rulesDraft().length > this.rulesMax ? 'err' : 'ok',
    );
  }

  async saveRules(): Promise<void> {
    this.savingRules.set(true);
    const t = this.target();
    const rules = this.rulesDraft();
    const procedures = [...this.procDraft()];
    const r =
      t === 'society'
        ? await this.village.send<Reply>({ type: 'society:setRules', societyId: this.society().id, rules, procedures })
        : await this.village.send<Reply>({ type: 'project:setRules', projectId: t, rules, procedures });
    if (r.ok) void this.proceduresSvc.load();
    this.savingRules.set(false);
    this.say(r.ok ? 'procédures enregistrées' : (r.error ?? 'échec'), r.ok ? 'ok' : 'err');
  }

  async saveSelection(): Promise<void> {
    this.saving.set(true);
    const t = this.target();
    const agents = [...this.draft()];
    const skills = [...this.draftSkills()];
    const results =
      t === 'society'
        ? await Promise.all([
            this.village.send<Reply>({ type: 'society:setAgents', societyId: this.society().id, names: agents }),
            this.village.send<Reply>({ type: 'society:setSkills', societyId: this.society().id, names: skills }),
          ])
        : await Promise.all([
            this.village.send<Reply>({ type: 'project:setAgents', projectId: t, names: agents }),
            this.village.send<Reply>({ type: 'project:setSkills', projectId: t, names: skills }),
          ]);
    this.saving.set(false);
    const failed = results.find((r) => !r.ok);
    if (failed) {
      this.say(failed.error ?? 'échec', 'err');
      return;
    }
    if (t === 'society') {
      this.chosen.set(new Set(agents));
      this.chosenSkills.set(new Set(skills));
    }
    this.say('affectation enregistrée', 'ok');
  }

  toggleProject(id: string): void {
    this.chosenProjects.set(toggle(this.chosenProjects(), id));
  }
  toggleChosen(name: string): void {
    this.chosen.set(toggle(this.chosen(), name));
  }
  toggleChosenSkill(name: string): void {
    this.chosenSkills.set(toggle(this.chosenSkills(), name));
  }
  toggleDraft(name: string): void {
    this.draft.set(toggle(this.draft(), name));
  }
  toggleDraftSkill(name: string): void {
    this.draftSkills.set(toggle(this.draftSkills(), name));
  }

  submit(event: Event): void {
    event.preventDefault();
    const mission = this.missionText().trim();
    if (!mission) return;
    if (!this.chosenProjects().size) {
      this.say('choisis au moins un projet pour la mission', 'err');
      return;
    }
    this.hire.emit({
      mission,
      title: this.missionTitle().trim(),
      branch: this.branchMode() === 'existing' ? this.chosenBranch() : this.newBranch().trim(),
      attachments: this.files().filter((f) => f.state === 'ok' && f.id).map((f) => f.id!),
      projectIds: [...this.chosenProjects()],
      agents: [...this.chosen()],
      skills: [...this.chosenSkills()],
    });
    this.missionText.set('');
    this.missionTitle.set('');
    // Taken by the mission: only the thumbnails are let go here.
    this.clearFiles(false);
    this.resetBranch();
    this.chosenProjects.set(new Set());
    this.composing.set(false);
    this.fromTicket.set(null);
    this.pickingTicket.set(false);
    this.say('mission lancée : le manager se prépare', 'ok');
  }

  dot(color: string): string {
    const map: Record<string, string> = {
      blue: '#5b9dff',
      green: '#4ec98a',
      orange: '#f5a524',
      purple: '#a78bfa',
      pink: '#f472b6',
      cyan: '#3fc9d4',
      red: '#f4685f',
      yellow: '#e6c34a',
    };
    return map[color] ?? '#7d8798';
  }

  private say(text: string, kind: 'ok' | 'err' | ''): void {
    this.msg.set(text);
    this.msgKind.set(kind);
  }
}

/** A ticket's number in a branch name: `4757` but not `14757`; `APP-12` but not `APP-123`. */
export function ticketRef(key: string): RegExp {
  const ref = key.replace(/^#/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A bare number may follow letters (`AB4757`); a key may not (`XAPP-12`).
  const before = /^\d+$/.test(ref) ? '[^0-9]' : '[^0-9a-z]';
  return new RegExp(`(^|${before})${ref}($|[^0-9])`, 'i');
}

/** The daemon's caps, checked here first so a refusal is instant. */
const MAX_FILES = 20;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

interface AttachedFile {
  key: string;
  /** The daemon's staging id, once uploaded. */
  id?: string;
  name: string;
  size: number;
  state: 'uploading' | 'ok' | 'err';
  error?: string;
  /** A local thumbnail, for images. */
  preview?: string;
}

export const STATE_LABEL: Record<string, string> = {
  working: 'au travail',
  thinking: 'réfléchit',
  idle: 'en attente',
  blocked: 'bloqué',
  done: 'terminé',
  preparing: 'préparation…',
  orphan: 'arrêté · réveiller',
  crashed: 'a planté',
};

function toggle(set: Set<string>, name: string): Set<string> {
  const next = new Set(set);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  return next;
}

const PANEL_WIDTH_KEY = 'av.societyPanelWidth';
const MIN_PANEL_WIDTH = 280;

/** Wide enough for its forms, never so wide the village disappears. */
function clampPanelWidth(px: number): number {
  const max = Math.max(MIN_PANEL_WIDTH, Math.round(window.innerWidth * 0.9));
  return Math.min(max, Math.max(MIN_PANEL_WIDTH, Math.round(px)));
}

function readPanelWidth(): number | null {
  const n = Number(localStorage.getItem(PANEL_WIDTH_KEY));
  return n > 0 ? clampPanelWidth(n) : null;
}
